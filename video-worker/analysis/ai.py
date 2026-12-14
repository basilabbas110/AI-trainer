"""Multimodal exercise recognition and grounded coaching feedback (OpenAI)."""
from __future__ import annotations

import json
import os

from openai import OpenAI

_client: OpenAI | None = None
MODEL = os.environ.get("OPENAI_VISION_MODEL", os.environ.get("OPENAI_MODEL", "gpt-4.1"))


def client() -> OpenAI:
    global _client
    if _client is None:
        _client = OpenAI()
    return _client


def recognise(frames_b64: list[str], catalogue: list[str], hint: str | None) -> dict:
    """
    Identify the exercise from keyframes. Returns
    {"exercise": str|None, "variation": str|None, "confidence": 0..1, "camera_view": str, "equipment": str, "notes": str}
    """
    content: list[dict] = [{
        "type": "text",
        "text": (
            "These are frames, in order, from one gym exercise video. Identify the exercise.\n"
            f"Prefer a name from this catalogue when it matches: {json.dumps(catalogue)}.\n"
            f"The trainer's caption/hint was: {json.dumps(hint)} (may be empty or informal).\n"
            "If the person is not clearly visible or you are unsure, give low confidence rather than guessing.\n"
            'Answer JSON only: {"exercise": string|null, "variation": string|null, "confidence": number 0-1, '
            '"camera_view": "front"|"side"|"diagonal"|"back"|"unclear", "equipment": string, "notes": string}'
        ),
    }]
    for f in frames_b64:
        content.append({"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{f}", "detail": "low"}})
    r = client().chat.completions.create(
        model=MODEL, temperature=0, response_format={"type": "json_object"},
        messages=[{"role": "user", "content": content}],
    )
    try:
        data = json.loads(r.choices[0].message.content or "{}")
    except json.JSONDecodeError:
        data = {}
    data["confidence"] = float(max(0.0, min(1.0, data.get("confidence") or 0)))
    return data


def coaching_feedback(exercise: str, analysis: dict, comparison: dict | None) -> str:
    """Short trainer-facing feedback that only uses the measured facts."""
    r = client().chat.completions.create(
        model=MODEL, temperature=0.3,
        messages=[
            {"role": "system", "content": (
                "You are an experienced strength coach writing feedback for a personal trainer about their client's video. "
                "Use ONLY the measurements provided. Do not invent problems that are not in the data. "
                "If quality flags say the camera angle or visibility was poor, say what could not be judged. "
                "Give 1-2 specific coaching cues for the most important issue and one recommendation. Max 90 words. Plain text."
            )},
            {"role": "user", "content": json.dumps({"exercise": exercise, "analysis": analysis, "compared_to_previous": comparison})},
        ],
    )
    return (r.choices[0].message.content or "").strip()
