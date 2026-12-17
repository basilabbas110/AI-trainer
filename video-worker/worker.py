"""
Video analysis worker.

Loop: claim the next uploaded video (Supabase RPC claim_next_video) → download → validate
(ffprobe: size, format, streams, resolution, duration) → normalise with FFmpeg → transcribe
speech (optional) → MediaPipe pose → recognise the exercise (OpenAI vision) → biomechanics,
rep counting and form checks → structured report → save → WhatsApp the client (when the
client sent the video) and the trainer.
"""
from __future__ import annotations

import hmac
import json
import os
import re
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import time
import traceback
from datetime import datetime, timezone

import requests
from supabase import create_client

from analysis import ai
from analysis.exercises import family_for
from analysis.media import VideoRejected, extract_audio, frame_stats, normalise, probe, spoken_count
from analysis.metrics import REP_RELIABLE, analyse
from analysis.pose import extract_pose, keyframes_b64, thumbnail_jpeg
from analysis.report import build_report, client_message, grade_quality, trainer_message

SB = create_client(os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_ROLE_KEY"])
WA_TOKEN = os.environ.get("WHATSAPP_TOKEN")
WA_PHONE_ID = os.environ.get("PHONE_NUMBER_ID") or os.environ.get("WHATSAPP_PHONE_NUMBER_ID")
WA_VERSION = os.environ.get("WHATSAPP_API_VERSION", "v25.0")
# WHATSAPP_PROVIDER=whapi sends through Whapi.Cloud instead of Meta's Cloud API.
USE_WHAPI = os.environ.get("WHATSAPP_PROVIDER", "meta").strip().lower() == "whapi"
WHAPI_TOKEN = os.environ.get("WHAPI_TOKEN")
WHAPI_API_URL = os.environ.get("WHAPI_API_URL", "https://gate.whapi.cloud").rstrip("/")
DASHBOARD_URL = os.environ.get("DASHBOARD_URL", "")
POLL_SECONDS = float(os.environ.get("POLL_SECONDS", "5"))
# auto: clients who send a video get their results on WhatsApp right away. off: trainer only.
CLIENT_NOTIFICATIONS = os.environ.get("CLIENT_VIDEO_NOTIFICATIONS", "auto").strip().lower()
TRANSCRIBE_AUDIO = os.environ.get("VIDEO_AUDIO_TRANSCRIPTION", "true").strip().lower() != "false"
MODEL_VERSION = "mediapipe-pose-landmarker+openai-vision+heuristic-v2"
RECOGNITION_MIN_CONFIDENCE = 0.6
RECOGNISED_MIN_CONFIDENCE = 0.4


_DIGITS = re.compile(r"\+?\d[\d\s-]{6,}\d")


def redact(text: str) -> str:
    """Logs can be public (GitHub Actions on a public repo): mask phone-number-like digit runs."""
    return _DIGITS.sub("***", text)


def log(*a):
    print(datetime.now().isoformat(timespec="seconds"), redact(" ".join(str(x) for x in a)), flush=True)


# ---------------------------------------------------------------- WhatsApp

def send_whatsapp(to: str | None, text: str) -> str | None:
    """Send a text message; returns the WhatsApp message id, or None if it was not sent."""
    if not to:
        return None
    try:
        if USE_WHAPI:
            if not WHAPI_TOKEN:
                return None
            r = requests.post(
                f"{WHAPI_API_URL}/messages/text",
                headers={"Authorization": f"Bearer {WHAPI_TOKEN}"},
                json={"to": "".join(ch for ch in to if ch.isdigit()), "body": text[:4000]},
                timeout=20,
            )
            if not r.ok:
                log("whatsapp send failed", r.status_code, r.text[:1000])
                return None
            body = r.json()
            return (body.get("message") or {}).get("id") or body.get("id")
        if not (WA_TOKEN and WA_PHONE_ID):
            return None
        r = requests.post(
            f"https://graph.facebook.com/{WA_VERSION}/{WA_PHONE_ID}/messages",
            headers={"Authorization": f"Bearer {WA_TOKEN}"},
            json={"messaging_product": "whatsapp", "to": "".join(ch for ch in to if ch.isdigit()), "type": "text",
                  "text": {"body": text[:4000]}},
            timeout=20,
        )
        if not r.ok:
            log("whatsapp send failed", r.status_code, r.text[:1000])
            return None
        return ((r.json().get("messages") or [{}])[0]).get("id")
    except Exception as e:  # noqa: BLE001
        log("whatsapp send failed", e)
        return None


def notify_client(video: dict, client: dict, text: str) -> bool:
    """Message the client about their own video and log it in the conversation history."""
    if CLIENT_NOTIFICATIONS == "off" or video.get("source") != "client_whatsapp" or not client.get("phone"):
        return False
    msg_id = send_whatsapp(client["phone"], text)
    if not msg_id:
        return False
    try:
        SB.table("whatsapp_messages").upsert({
            "trainer_id": video["trainer_id"], "client_id": video["client_id"], "wa_message_id": msg_id,
            "direction": "outbound", "from_number": "bot", "to_number": client["phone"], "type": "text", "body": text,
        }, on_conflict="wa_message_id", ignore_duplicates=True).execute()
        SB.table("videos").update({"client_notified_at": datetime.now(timezone.utc).isoformat()}).eq("id", video["id"]).execute()
    except Exception as e:  # noqa: BLE001
        log("logging client message failed", e)
    return True


# ---------------------------------------------------------------- catalogue

def catalogue(trainer_id: str) -> list[dict]:
    r = SB.table("exercises").select("id,name,category,aliases").or_(f"trainer_id.is.null,trainer_id.eq.{trainer_id}").execute()
    return r.data or []


def match_exercise(name: str | None, cat: list[dict]) -> dict | None:
    if not name:
        return None
    n = name.lower().strip()
    exact = [e for e in cat if e["name"].lower() == n]
    if exact:
        return exact[0]
    alias = [e for e in cat if n in [a.lower() for a in (e.get("aliases") or [])]]
    if alias:
        return alias[0]
    hits = [e for e in cat if e["name"].lower() in n or n in e["name"].lower()]
    return hits[0] if len(hits) == 1 else None


def previous_analysis(client_id: str, exercise_id: str | None, before_video: str) -> dict | None:
    if not exercise_id:
        return None
    r = (SB.table("video_analyses").select("*").eq("client_id", client_id).eq("detected_exercise_id", exercise_id)
         .neq("video_id", before_video).order("created_at", desc=True).limit(1).execute())
    return (r.data or [None])[0]


def score_of(a: dict, key: str | None = None):
    ov = a.get("trainer_overrides") or {}
    if key is None:
        return ov.get("overall_score", a.get("overall_score"))
    return (a.get("scores") or {}).get(key)


def resolve_exercise(video: dict, recog: dict, cat: list[dict], flags: set[str]) -> tuple[dict | None, str | None, float]:
    """Trainer-confirmed exercise > caption (checked against the vision model) > vision model."""
    rec_conf = recog["confidence"]
    rec_ex = match_exercise(recog.get("exercise"), cat)
    rec_name = rec_ex["name"] if rec_ex else recog.get("exercise")
    if video.get("exercise_id"):
        ex = next((e for e in cat if e["id"] == video["exercise_id"]), None)
        if ex:
            return ex, ex["name"], 1.0
    hint_ex = match_exercise(video.get("exercise_hint"), cat)
    if hint_ex:
        same = rec_name is not None and family_for(rec_name, rec_ex and rec_ex.get("category")) == family_for(hint_ex["name"], hint_ex.get("category"))
        if not same and rec_name and rec_conf >= 0.75:
            flags.add("caption_mismatch")  # the video clearly shows something else than the caption says
            return rec_ex, rec_name, rec_conf
        return hint_ex, hint_ex["name"], max(0.9, rec_conf) if same else 0.8
    return rec_ex, rec_name, rec_conf


# ---------------------------------------------------------------- pipeline

def transcribe_video(raw: str, tmp: str, info: dict) -> str | None:
    if not (TRANSCRIBE_AUDIO and info.get("has_audio")):
        return None
    try:
        audio = os.path.join(tmp, "audio.mp3")
        volume = extract_audio(raw, audio)
        if volume is None or volume < -50:  # silent / no usable sound
            return None
        return ai.transcribe(audio)
    except Exception as e:  # noqa: BLE001 - audio is optional context only
        log("transcription skipped", e)
        return None


def process(video: dict):
    t_start = time.monotonic()
    vid, trainer_id, client_id = video["id"], video["trainer_id"], video["client_id"]
    trainer = SB.table("trainers").select("*").eq("id", trainer_id).single().execute().data
    client = SB.table("clients").select("full_name,phone").eq("id", client_id).single().execute().data
    log("processing", vid, video.get("source"))

    with tempfile.TemporaryDirectory() as tmp:
        raw = os.path.join(tmp, "raw")
        norm = os.path.join(tmp, "norm.mp4")
        with open(raw, "wb") as f:
            f.write(SB.storage.from_("client-videos").download(video["storage_path"]))
        info = probe(raw)  # raises VideoRejected
        t_dl = time.monotonic() - t_start
        with ThreadPoolExecutor(max_workers=3) as pool:
            # Speech transcription starts on the original file straight away.
            pending_speech = pool.submit(transcribe_video, raw, tmp, info)
            normalise(raw, norm, info["duration"])
            cat = catalogue(trainer_id)
            frames = keyframes_b64(norm, count=8)
            # Exercise recognition (OpenAI vision) runs while MediaPipe tracks the pose.
            pending_recog = pool.submit(ai.recognise, frames, [e["name"] for e in cat], video.get("exercise_hint"))
            t0 = time.monotonic()
            track = extract_pose(norm)
            t_pose = time.monotonic() - t0
            stats = frame_stats(norm)
            try:
                recog = pending_recog.result()
            except Exception as e:  # noqa: BLE001 - carry on with the caption / trainer's exercise
                log("recognition failed", e)
                recog = {"exercise": None, "confidence": 0.0, "visual_notes": [], "camera_view": None}
            transcript = pending_speech.result()

            # 1) Exercise recognition
            flags: set[str] = set()
            exercise, ex_name, confidence = resolve_exercise(video, recog, cat, flags)
            recognised = bool(ex_name) and confidence >= RECOGNISED_MIN_CONFIDENCE
            if confidence < RECOGNITION_MIN_CONFIDENCE:
                flags.add("low_recognition_confidence")
            if recog.get("camera_view") == "unclear":
                flags.add("poor_camera_angle")

            # 2) Biomechanics, reps and form checks
            fam = family_for(ex_name, exercise.get("category") if exercise else None) if recognised else None
            a = analyse(track, fam)
            flags.update(a.flags)
            spoken = spoken_count(transcript)
            if spoken is not None:
                a.metrics["spoken_count"] = spoken
                if a.rep_count is not None and abs(spoken - a.rep_count) > 1:
                    flags.add("rep_count_disagrees_with_audio")
                    a.rep_confidence = round(max(0.0, a.rep_confidence - 0.25), 3)
                    if a.rep_confidence < REP_RELIABLE:
                        a.rep_count, a.incomplete_reps = None, None
                        flags.add("low_rep_confidence")
            quality, problems, tips = grade_quality(track.detection_rate, a, stats, info)
            if info["truncated"]:
                flags.add("truncated")

            # 3) Comparison with the previous analysis of the same exercise
            prev = previous_analysis(client_id, exercise["id"] if exercise else None, vid)
            comparison = None
            if prev and a.overall is not None and score_of(prev) is not None:
                comparison = {
                    "previous_analysis_id": prev["id"],
                    "previous_date": prev["created_at"][:10],
                    "overall_delta": round(a.overall - float(score_of(prev)), 1),
                    "deltas": {k: round(v - float(score_of(prev, k)), 1) for k, v in a.scores.items() if score_of(prev, k) is not None},
                }

            # Pose data and the thumbnail are saved in the background while the report is written.
            base = video["storage_path"].rsplit(".", 1)[0]
            pose_path = f"{base}.pose.json"
            thumb_at = a.reps[0].peak if a.reps else 0.5

            def save_media() -> str | None:
                try:
                    SB.storage.from_("client-videos").upload(pose_path, json.dumps(track.to_json()).encode(), {"content-type": "application/json", "upsert": "true"})
                except Exception as e:  # noqa: BLE001 - the thumbnail is still worth saving
                    log("saving pose track failed", e)
                try:
                    thumb = thumbnail_jpeg(norm, thumb_at)
                    if not thumb:
                        return None
                    SB.storage.from_("client-videos").upload(f"{base}.jpg", thumb, {"content-type": "image/jpeg", "upsert": "true"})
                    return f"{base}.jpg"
                except Exception as e:  # noqa: BLE001 - never lose an analysis over a thumbnail
                    log("saving thumbnail failed", e)
                    return None

            pending_media = pool.submit(save_media)

            # 4) Report: numbers are measured; the model only words them
            facts = {
                "repetitions": a.rep_count, "incomplete_repetitions": a.incomplete_reps, "form_score_out_of_10": None if a.overall is None else round(a.overall / 10),
                "scores_out_of_100": a.scores, "measured_issues": [{k: i[k] for k in ("label", "detail", "cue", "severity") if k in i} for i in a.issues],
                "strengths": a.strengths, "assessed": a.assessed, "not_assessed": a.not_assessed, "camera_view": a.view,
                "video_quality": quality, "video_quality_problems": problems, "quality_flags": sorted(flags),
                "clearly_visible_notes": [n["note"] for n in recog["visual_notes"]], "compared_to_previous": comparison,
                "hold_seconds": a.metrics.get("hold_seconds"), "cadence_spm": a.metrics.get("cadence_spm"),
            }
            wording: dict = {}
            if recognised and quality != "Unusable":
                try:
                    wording = ai.report_wording(ex_name, facts)
                except Exception as e:  # noqa: BLE001 - fall back to the deterministic wording
                    log("report wording failed", e)
            report = build_report(
                exercise_name=ex_name, variation=recog.get("variation"), confidence=confidence, analysis=a, quality=quality,
                quality_problems=problems, tips=tips, wording=wording, visual_notes=recog["visual_notes"], recognised=recognised,
                truncated=info["truncated"],
            )
            insufficient = report["analysis_status"] == "insufficient_quality"
            feedback = wording.get("trainer_feedback") or (
                "The analysis could not be completed reliably: " + ", ".join(problems or ["the movement was not clearly visible"])
                + ". Ask the client to re-film with the whole body in frame, side-on or 45°, in good light."
                if insufficient else "; ".join(f"{i['label']}: {i['cue']}" for i in a.issues[:2]) or "No form issues detected.")

            # 5) Save the analysis
            thumb_path = pending_media.result()

        metrics = {k: v for k, v in a.metrics.items() if not k.startswith("_")}
        metrics.update(probe=info, frame_stats=stats, recognition={k: recog.get(k) for k in ("exercise", "variation", "confidence", "camera_view", "equipment", "person_visible")})
        issues = a.issues + [{"label": n["note"], "severity": "low", "source": "visual"} for n in recog["visual_notes"]]
        row = SB.table("video_analyses").insert({
            "trainer_id": trainer_id, "video_id": vid, "client_id": client_id,
            "detected_exercise_id": exercise["id"] if exercise else None,
            "detected_variation": recog.get("variation"),
            "recognition_confidence": round(confidence, 3),
            "rep_count": report["repetitions"],
            "rep_count_confidence": a.rep_confidence if a.reps else None,
            "overall_score": None if insufficient else a.overall,
            "scores": {} if insufficient else a.scores,
            "strengths": [] if insufficient else a.strengths,
            "issues": issues,
            "coaching_feedback": feedback,
            "quality_flags": sorted(flags),
            "compared_to_analysis_id": comparison["previous_analysis_id"] if comparison else None,
            "comparison": comparison,
            "metrics": metrics,
            "pose_data_path": pose_path,
            "model_version": MODEL_VERSION,
            "report": report,
            "transcript": transcript,
        }).execute().data[0]

        SB.table("videos").update({
            "status": "analysed" if report["analysis_status"] == "completed" and not (flags - {"truncated"}) else "needs_review",
            "exercise_id": exercise["id"] if exercise else video.get("exercise_id"),
            "duration_seconds": info["duration"], "size_bytes": info["size_bytes"],
            "thumbnail_path": thumb_path, "error": None,
        }).eq("id", vid).execute()

    # 6) Tell the client (their own video) and the trainer
    first = (client["full_name"] or "there").split(" ")[0]
    notified = notify_client(video, client, client_message(report, first, trainer.get("full_name") or "Your trainer", wording.get("client_summary")))
    folder = exercise["category"] if exercise and exercise.get("category") else (ex_name or "Unsorted")
    link = f"{DASHBOARD_URL}/clients/{client_id}?tab=videos" if DASHBOARD_URL else None
    send_whatsapp(trainer.get("whatsapp_number"), trainer_message(report, client["full_name"], sorted(flags), comparison, feedback, folder, notified, link))
    log("done", vid, row["id"], report["analysis_status"],
        f"total {time.monotonic() - t_start:.1f}s (download+checks {t_dl:.1f}s, pose {t_pose:.1f}s for {len(track.times)} frames)")


# ---------------------------------------------------------------- failures

def fail(video: dict, reason: str, client_text: str | None, trainer_text: str):
    SB.table("videos").update({"status": "failed", "error": reason[:500], "locked_at": datetime.now(timezone.utc).isoformat()}).eq("id", video["id"]).execute()
    client = SB.table("clients").select("full_name,phone").eq("id", video["client_id"]).single().execute().data or {}
    trainer = SB.table("trainers").select("whatsapp_number").eq("id", video["trainer_id"]).single().execute().data or {}
    notified = bool(client_text) and notify_client(video, client, client_text)
    send_whatsapp(trainer.get("whatsapp_number"), trainer_text.replace("{client}", client.get("full_name") or "a client")
                  + ("\nThe client has been told how to re-send it." if notified else ""))


def run_next() -> bool | None:
    """Claim and analyse one video. True: one was handled, False: the queue is empty, None: claiming failed."""
    try:
        claimed = SB.rpc("claim_next_video").execute().data or []
    except Exception as e:  # noqa: BLE001
        log("claim failed", e)
        return None
    if not claimed:
        return False
    video = claimed[0]
    STATE["processing"] = video["id"]
    try:
        process(video)
        STATE["processed"] += 1
    except VideoRejected as e:
        # Validation failures are final: retrying the same file gives the same answer.
        log("rejected", video["id"], e.code)
        _safe(fail, video, f"{e.code}: {e.message}", f"⚠️ {e.message}", "⚠️ A video for *{client}* couldn't be analysed: " + e.message)
    except Exception as e:  # noqa: BLE001
        log(traceback.format_exc())
        STATE["last_error"] = str(e)[:300]
        if video.get("attempts", 1) >= 3:
            _safe(fail, video, str(e), "⚠️ Sorry, I couldn't analyse your video this time – your trainer has been notified. "
                                       "You can also try sending it again.",
                  "⚠️ I couldn't analyse a video for *{client}* (it may be corrupted, or the analysis service is unavailable). "
                  "Please try sending it again.")
        else:
            retry = {"status": "uploaded", "error": str(e)[:500], "locked_at": datetime.now(timezone.utc).isoformat()}
            _safe(lambda: SB.table("videos").update(retry).eq("id", video["id"]).execute())
    finally:
        STATE["processing"] = None
    return True


def _safe(fn, *args):
    try:
        fn(*args)
    except Exception as e:  # noqa: BLE001 - reporting a failure must never stop the worker
        log("failure handling failed", e)


def drain(max_seconds: float = 50 * 60) -> int:
    """Analyse videos until the queue is empty (bounded, to stay inside a Cloud Run request)."""
    done, started = 0, time.monotonic()
    while time.monotonic() - started < max_seconds:
        if not run_next():
            break
        done += 1
    return done


# ---------------------------------------------------------------- HTTP endpoint
# GET /          health check (no secret needed)
# GET|POST /wake  analyse waiting videos now. Needs "Authorization: Bearer <WORKER_SECRET>" when set.
#   WORKER_MODE=loop (default; PC, Docker): only nudges the polling loop and answers at once.
#   WORKER_MODE=http (Google Cloud Run): analyses the whole queue inside the request, because
#   Cloud Run only gives the container CPU while a request is open, then answers.

WORKER_MODE = os.environ.get("WORKER_MODE", "loop").strip().lower()
WORKER_SECRET = os.environ.get("WORKER_SECRET", "")
WAKE = threading.Event()
DRAINING = threading.Lock()
STATE: dict = {"started_at": datetime.now(timezone.utc).isoformat(), "processing": None, "processed": 0, "last_error": None}


class _Handler(BaseHTTPRequestHandler):
    def _send(self, code: int, payload: dict):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        path = self.path.split("?")[0].rstrip("/")
        if path != "/wake":
            return self._send(200, {"ok": True, "service": "video-worker", "mode": WORKER_MODE, "processed": STATE["processed"]})
        if WORKER_SECRET and not hmac.compare_digest(self.headers.get("Authorization", ""), f"Bearer {WORKER_SECRET}"):
            return self._send(401, {"ok": False, "error": "unauthorized"})
        if WORKER_MODE != "http":
            WAKE.set()
            return self._send(200, {"ok": True, "woken": True})
        if not DRAINING.acquire(blocking=False):
            return self._send(200, {"ok": True, "busy": True})
        try:
            n = drain()
        finally:
            DRAINING.release()
        self._send(200, {"ok": True, "processed": n})

    do_POST = do_GET

    def log_message(self, *args):  # keep the logs for analyses
        pass


def serve_http(foreground: bool = False):
    port = os.environ.get("PORT")
    if not port:
        if foreground:
            raise SystemExit("WORKER_MODE=http needs PORT")
        return
    server = ThreadingHTTPServer(("0.0.0.0", int(port)), _Handler)
    log("http endpoint on port", port, "mode", WORKER_MODE)
    if foreground:
        server.serve_forever()
    threading.Thread(target=server.serve_forever, daemon=True).start()


def run_once():
    """WORKER_MODE=once (GitHub Actions): analyse the queue, wait a little for more videos, then exit."""
    linger = float(os.environ.get("WORKER_LINGER_SECONDS", "90"))
    limit = float(os.environ.get("WORKER_MAX_SECONDS", str(25 * 60)))
    started = idle_since = time.monotonic()
    while time.monotonic() - started < limit:
        result = run_next()
        if result:
            idle_since = time.monotonic()
            continue
        if time.monotonic() - idle_since > linger:
            break
        time.sleep(POLL_SECONDS * (2 if result is None else 1))
    log("queue empty, exiting after", STATE["processed"], "video(s)")


def main():
    log("video worker started", "mode:", WORKER_MODE, "client notifications:", CLIENT_NOTIFICATIONS)
    if WORKER_MODE == "once":
        run_once()
        return
    if WORKER_MODE == "http":
        serve_http(foreground=True)
        return
    serve_http()
    while True:
        result = run_next()
        if result is None:
            time.sleep(POLL_SECONDS * 2)
        elif result is False:
            WAKE.wait(POLL_SECONDS)
            WAKE.clear()


if __name__ == "__main__":
    main()
