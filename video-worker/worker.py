"""
Video analysis worker.

Loop: claim the next uploaded video (Supabase RPC claim_next_video) → download →
normalise with FFmpeg → MediaPipe pose → recognise exercise → biomechanics →
grounded feedback → compare with previous video → save analysis → WhatsApp the trainer.
"""
from __future__ import annotations

import json
import os
import subprocess
import tempfile
import time
import traceback
from datetime import datetime, timezone

import requests
from supabase import create_client

from analysis.ai import coaching_feedback, recognise
from analysis.metrics import analyse, family_for
from analysis.pose import extract_pose, keyframes_b64, thumbnail_jpeg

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
MODEL_VERSION = "mediapipe-pose-landmarker+heuristic-v1"
RECOGNITION_MIN_CONFIDENCE = 0.6
MAX_SECONDS = int(os.environ.get("MAX_VIDEO_SECONDS", "90"))


def log(*a):
    print(datetime.now().isoformat(timespec="seconds"), *a, flush=True)


def send_whatsapp(to: str | None, text: str):
    if not to:
        return
    try:
        if USE_WHAPI:
            if not WHAPI_TOKEN:
                return
            r = requests.post(
                f"{WHAPI_API_URL}/messages/text",
                headers={"Authorization": f"Bearer {WHAPI_TOKEN}"},
                json={"to": to.lstrip("+"), "body": text[:4000]},
                timeout=20,
            )
            if not r.ok:
                log("whatsapp send failed", r.status_code, r.text[:1000])
            return
        if not (WA_TOKEN and WA_PHONE_ID):
            return
        r = requests.post(
            f"https://graph.facebook.com/{WA_VERSION}/{WA_PHONE_ID}/messages",
            headers={"Authorization": f"Bearer {WA_TOKEN}"},
            json={"messaging_product": "whatsapp", "to": to.lstrip("+"), "type": "text", "text": {"body": text[:4000]}},
            timeout=20,
        )
        if not r.ok:
            log("whatsapp send failed", r.status_code, r.text[:1000])
    except Exception as e:  # noqa: BLE001
        log("whatsapp send failed", e)


def normalise(src: str, dst: str):
    """Max 720p, 15 fps, no audio, first MAX_SECONDS seconds, rotation applied."""
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", src, "-t", str(MAX_SECONDS),
         "-vf", "scale='if(gt(iw,ih),min(1280,iw),-2)':'if(gt(iw,ih),-2,min(1280,ih))',fps=15",
         "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", dst],
        check=True,
    )


def catalogue(trainer_id: str) -> list[dict]:
    r = SB.table("exercises").select("id,name,category,aliases").or_(f"trainer_id.is.null,trainer_id.eq.{trainer_id}").execute()
    return r.data or []


def match_exercise(name: str | None, cat: list[dict]) -> dict | None:
    if not name:
        return None
    n = name.lower().strip()
    for e in cat:
        if e["name"].lower() == n or n in [a.lower() for a in (e.get("aliases") or [])]:
            return e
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


def process(video: dict):
    vid, trainer_id, client_id = video["id"], video["trainer_id"], video["client_id"]
    trainer = SB.table("trainers").select("*").eq("id", trainer_id).single().execute().data
    client = SB.table("clients").select("full_name").eq("id", client_id).single().execute().data
    log("processing", vid, client["full_name"])

    with tempfile.TemporaryDirectory() as tmp:
        raw = os.path.join(tmp, "raw")
        norm = os.path.join(tmp, "norm.mp4")
        with open(raw, "wb") as f:
            f.write(SB.storage.from_("client-videos").download(video["storage_path"]))
        normalise(raw, norm)

        track = extract_pose(norm)
        cat = catalogue(trainer_id)

        # 1) Exercise: trainer-confirmed > hint match > vision model
        recog = recognise(keyframes_b64(norm), [e["name"] for e in cat], video.get("exercise_hint"))
        exercise = None
        if video.get("exercise_id"):
            exercise = next((e for e in cat if e["id"] == video["exercise_id"]), None)
        exercise = exercise or match_exercise(video.get("exercise_hint"), cat) or match_exercise(recog.get("exercise"), cat)
        confidence = 1.0 if (video.get("exercise_id") or match_exercise(video.get("exercise_hint"), cat)) else recog["confidence"]
        ex_name = exercise["name"] if exercise else (recog.get("exercise") or "Unknown exercise")

        # 2) Biomechanics
        fam = family_for(ex_name, exercise.get("category") if exercise else None)
        a = analyse(track, fam)
        flags = set(a.flags)
        if confidence < RECOGNITION_MIN_CONFIDENCE:
            flags.add("low_recognition_confidence")
        if recog.get("camera_view") == "unclear":
            flags.add("poor_camera_angle")
        if track.detection_rate < 0.3:
            flags.update({"body_obstructed", "no_person_detected"})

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

        analysis_payload = {
            "reps": len(a.reps), "rep_confidence": a.rep_confidence, "scores": a.scores, "overall": a.overall,
            "issues": a.issues, "strengths": a.strengths, "quality_flags": sorted(flags), "metrics": a.metrics,
            "variation": recog.get("variation"),
        }
        unreliable = {"no_person_detected", "body_obstructed"} & flags or a.overall is None
        feedback = (
            "The analysis could not be completed reliably: "
            + ", ".join(f.replace("_", " ") for f in sorted(flags))
            + ". Please re-film with the whole body in frame, side-on or 45°, in good light."
            if unreliable else coaching_feedback(ex_name, analysis_payload, comparison)
        )

        # 4) Save pose data + thumbnail
        base = video["storage_path"].rsplit(".", 1)[0]
        pose_path = f"{base}.pose.json"
        SB.storage.from_("client-videos").upload(pose_path, json.dumps(track.to_json()).encode(), {"content-type": "application/json", "upsert": "true"})
        thumb = thumbnail_jpeg(norm, a.reps[0].bottom if a.reps else 0.5)
        thumb_path = None
        if thumb:
            thumb_path = f"{base}.jpg"
            SB.storage.from_("client-videos").upload(thumb_path, thumb, {"content-type": "image/jpeg", "upsert": "true"})

        row = SB.table("video_analyses").insert({
            "trainer_id": trainer_id, "video_id": vid, "client_id": client_id,
            "detected_exercise_id": exercise["id"] if exercise else None,
            "detected_variation": recog.get("variation"),
            "recognition_confidence": round(confidence, 3),
            "rep_count": len(a.reps) if a.reps else None,
            "rep_count_confidence": a.rep_confidence,
            "overall_score": None if unreliable else a.overall,
            "scores": {} if unreliable else a.scores,
            "strengths": [] if unreliable else a.strengths,
            "issues": a.issues,
            "coaching_feedback": feedback,
            "quality_flags": sorted(flags),
            "compared_to_analysis_id": comparison["previous_analysis_id"] if comparison else None,
            "comparison": comparison,
            "pose_data_path": pose_path,
            "model_version": MODEL_VERSION,
        }).execute().data[0]

        SB.table("videos").update({
            "status": "needs_review" if flags else "analysed",
            "exercise_id": exercise["id"] if exercise else video.get("exercise_id"),
            "duration_seconds": round(float(track.times[-1]), 2) if len(track.times) else None,
            "thumbnail_path": thumb_path, "error": None,
        }).eq("id", vid).execute()

    # 5) Tell the trainer
    lines = [f"🎥 *AI analysis – {ex_name}*", f"Client: *{client['full_name']}*"]
    if recog.get("variation"):
        lines.append(f"Variation: {recog['variation']}")
    if not unreliable:
        lines.append(f"Score: *{a.overall:.0f}/100* (heuristic, please review)")
        names = {"posture": "Posture", "range_of_motion": "Range of motion", "stability": "Stability", "movement_control": "Movement control"}
        lines += [f"• {names[k]}: {v:.0f}%" for k, v in a.scores.items()]
        if a.reps:
            lines.append(f"Reps counted: {len(a.reps)}" + (" (low confidence)" if a.rep_confidence < 0.6 else ""))
    if a.strengths and not unreliable:
        lines.append("\n*Strengths*\n" + "\n".join(f"• {s}" for s in a.strengths))
    timed = [i for i in a.issues if "at" in i or "t_start" in i]
    if a.issues:
        lines.append("\n*Areas to review*")
        for i in a.issues[:4]:
            ts = f" @ {i.get('at', i.get('t_start')):.1f}s" if i in timed else ""
            lines.append(f"• {i['label']}{ts}")
    lines.append(f"\n{feedback}")
    if comparison:
        d = comparison["overall_delta"]
        lines.append(f"\nVs {comparison['previous_date']}: {'+' if d >= 0 else ''}{d} points")
    if flags:
        lines.append(f"\n⚠️ Check: {', '.join(f.replace('_', ' ') for f in sorted(flags))}")
    lines.append(f"\nSaved to {client['full_name']} / Exercises / {exercise['category'] if exercise and exercise.get('category') else ex_name}")
    lines.append('Reply e.g. "that was a front squat, 6 reps" to correct it.')
    if DASHBOARD_URL:
        lines.append(f"{DASHBOARD_URL}/clients/{client_id}?tab=videos")
    send_whatsapp(trainer.get("whatsapp_number"), "\n".join(lines))
    log("done", vid, row["id"])


def main():
    log("video worker started")
    while True:
        try:
            claimed = SB.rpc("claim_next_video").execute().data or []
        except Exception as e:  # noqa: BLE001
            log("claim failed", e)
            time.sleep(POLL_SECONDS * 2)
            continue
        if not claimed:
            time.sleep(POLL_SECONDS)
            continue
        video = claimed[0]
        try:
            process(video)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            final = video.get("attempts", 1) >= 3
            SB.table("videos").update({"status": "failed" if final else "uploaded", "error": str(e)[:500],
                                       "locked_at": datetime.now(timezone.utc).isoformat()}).eq("id", video["id"]).execute()
            if final:
                trainer = SB.table("trainers").select("whatsapp_number").eq("id", video["trainer_id"]).single().execute().data
                send_whatsapp(trainer.get("whatsapp_number"), "⚠️ I couldn't analyse a video you sent (it may be corrupted or too short). Please try sending it again.")


if __name__ == "__main__":
    main()
