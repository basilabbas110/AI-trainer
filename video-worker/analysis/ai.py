"""OpenAI: multimodal exercise recognition, audio transcription and grounded report wording."""
from __future__ import annotations

import json
import os

from openai import OpenAI

from .exercises import SUPPORTED

_client: OpenAI | None = None
MODEL = os.environ.get("OPENAI_VISION_MODEL", os.environ.get("OPENAI_MODEL", "gpt-4.1"))
# Report wording is short and grounded in given facts: a small, fast model is enough.
TEXT_MODEL = os.environ.get("OPENAI_REPORT_MODEL") or (
    os.environ.get("OPENAI_MODEL", MODEL) if os.environ.get("OPENAI_BASE_URL") else "gpt-4.1-mini")
TRANSCRIBE_MODEL = os.environ.get("OPENAI_TRANSCRIBE_MODEL") or (
    "whisper-large-v3-turbo" if "groq.com" in os.environ.get("OPENAI_BASE_URL", "") else "gpt-4o-mini-transcribe")


def client() -> OpenAI:
    global _client
    if _client is None:
        # A slow API must never hold a video for minutes: fail fast and use the fallbacks.
        _client = OpenAI(timeout=float(os.environ.get("OPENAI_TIMEOUT_SECONDS", "30")), max_retries=1)
    return _client


def _json(text: str | None) -> dict:
    try:
        data = json.loads(text or "{}")
        return data if isinstance(data, dict) else {}
    except json.JSONDecodeError:
        return {}


def transcribe(audio_path: str) -> str | None:
    with open(audio_path, "rb") as f:
        r = client().audio.transcriptions.create(model=TRANSCRIBE_MODEL, file=f)
    text = (getattr(r, "text", "") or "").strip()
    return text or None


def recognise(frames_b64: list[str], catalogue: list[str], hint: str | None, transcript: str | None = None) -> dict:
    """
    Identify the exercise from ordered keyframes. Returns
    {"exercise": str|None, "variation": str|None, "confidence": 0..1, "camera_view": str,
     "equipment": str, "person_visible": bool, "visual_notes": [{"note": str, "confidence": 0..1}]}
    """
    supported = list(SUPPORTED)
    extra = [c for c in catalogue if c not in supported]
    content: list[dict] = [{
        "type": "text",
        "text": (
            "These are frames, in time order, from one gym exercise video. Identify the exercise being performed.\n"
            f"Choose one of these names when it matches: {json.dumps(supported)}.\n"
            f"Otherwise use one of these: {json.dumps(extra[:80])}, or a short standard exercise name.\n"
            "Distinguish carefully: Bicep Curl (palms up/forward) vs Hammer Curl (palms facing each other, neutral grip); "
            "Lateral Raise (arms out to the sides) vs Shoulder Press (pressing overhead); Chest Fly (wide arc, fixed elbows) vs Bench Press; "
            "Lat Pulldown (seated at a cable machine) vs Pull-up (hanging from a bar); Tricep Pushdown (cable, elbows at sides, pushing down).\n"
            f"Caption sent with the video (may be empty or informal): {json.dumps(hint)}.\n"
            f"Speech heard in the video (may be empty): {json.dumps((transcript or '')[:600])}.\n"
            "If no person is clearly visible, or you are unsure, give a LOW confidence rather than guessing; use null if it is not an exercise video.\n"
            "visual_notes: only form points that are CLEARLY visible in several frames (e.g. grip, head position, equipment setup). "
            "Do not estimate angles or counts. Leave the list empty when unsure.\n"
            'Answer JSON only: {"exercise": string|null, "variation": string|null, "confidence": number 0-1, '
            '"camera_view": "front"|"side"|"diagonal"|"back"|"unclear", "equipment": string, "person_visible": boolean, '
            '"visual_notes": [{"note": string, "confidence": number 0-1}]}'
        ),
    }]
    for f in frames_b64:
        content.append({"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{f}", "detail": "low"}})
    r = client().chat.completions.create(
        model=MODEL, temperature=0, response_format={"type": "json_object"},
        messages=[{"role": "user", "content": content}],
    )
    data = _json(r.choices[0].message.content)
    try:
        data["confidence"] = float(max(0.0, min(1.0, float(data.get("confidence") or 0))))
    except (TypeError, ValueError):
        data["confidence"] = 0.0
    notes = data.get("visual_notes") if isinstance(data.get("visual_notes"), list) else []
    data["visual_notes"] = [n for n in notes if isinstance(n, dict) and n.get("note") and float(n.get("confidence") or 0) >= 0.8][:3]
    return data


def report_wording(exercise: str, facts: dict) -> dict:
    """
    Phrase the report from measured facts only. Returns
    {"posture_analysis": str|None, "trainer_feedback": str, "client_summary": str}
    """
    r = client().chat.completions.create(
        model=TEXT_MODEL, temperature=0.2, response_format={"type": "json_object"},
        messages=[
            {"role": "system", "content": (
                "You are an experienced strength coach. You write up an automated video form analysis. "
                "Use ONLY the facts in the JSON you are given: measured issues, assessed checks, checks that could NOT be assessed, "
                "quality flags and clearly visible notes. Never add a problem, angle, count or body part that is not in the facts. "
                "If something could not be assessed, say so instead of judging it. Plain text, no markdown.\n"
                'Return JSON: {"posture_analysis": one or two sentences on body position/alignment based on the assessed checks '
                '(null if nothing about posture was assessed), '
                '"trainer_feedback": max 80 words for the personal trainer: the most important issue, 1-2 coaching cues, what to check on video, '
                '"client_summary": max 50 words, friendly and encouraging, addressed to the client ("you"), with the one or two most important fixes}'
            )},
            {"role": "user", "content": json.dumps({"exercise": exercise, **facts}, default=str)},
        ],
    )
    data = _json(r.choices[0].message.content)
    return {k: (str(data[k]).strip() if data.get(k) else None) for k in ("posture_analysis", "trainer_feedback", "client_summary")}
