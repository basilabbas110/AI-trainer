"""Structured analysis report, video-quality grading and the WhatsApp messages built from it."""
from __future__ import annotations

from .metrics import Analysis

SEVERITY = {"high": 0, "medium": 1, "low": 2}
REFILM_TIPS = {
    "framing": "Keep your whole body in the frame, head to feet, for the entire set",
    "angle": "Film from the side or at a 45° angle, about 2–3 m away, with the phone at hip height",
    "dark": "Film in good light and avoid a bright window behind you",
    "bright": "Avoid filming straight into bright light",
    "blur": "Keep the phone still – lean it against something or use a stand",
    "resolution": "Record in normal camera quality (not a low-quality or compressed video)",
    "short": "Film at least 3 full repetitions",
}


def grade_quality(detection_rate: float, analysis: Analysis, stats: dict, probe: dict) -> tuple[str, list[str], list[str]]:
    """Returns (label, problems, re-film tip keys). Label: Good | Fair | Poor | Unusable."""
    problems: list[str] = []
    tips: list[str] = []
    if detection_rate < 0.3:
        problems.append("person not detected in most of the video")
        tips.append("framing")
    elif detection_rate < 0.6:
        problems.append("body partly out of frame or blocked")
        tips.append("framing")
    if analysis.metrics.get("visible_fraction", 1.0) < 0.6 and detection_rate >= 0.3:
        problems.append("key joints hidden from this camera angle")
        tips.append("angle")
    b, s = stats.get("brightness"), stats.get("sharpness")
    if b is not None and b < 50:
        problems.append("too dark")
        tips.append("dark")
    elif b is not None and b > 225:
        problems.append("overexposed")
        tips.append("bright")
    if s is not None and s < 25:
        problems.append("blurry / out of focus")
        tips.append("blur")
    if min(probe.get("width", 999), probe.get("height", 999)) < 360:
        problems.append("low resolution")
        tips.append("resolution")
    if "too_short" in analysis.flags:
        problems.append("very short clip")
        tips.append("short")
    if detection_rate < 0.3:
        label = "Unusable"
    elif len(problems) >= 2 or detection_rate < 0.6:
        label = "Poor"
    elif problems:
        label = "Fair"
    else:
        label = "Good"
    return label, problems, list(dict.fromkeys(tips))


def build_report(*, exercise_name: str | None, variation: str | None, confidence: float, analysis: Analysis,
                 quality: str, quality_problems: list[str], tips: list[str], wording: dict, visual_notes: list[dict],
                 recognised: bool, truncated: bool) -> dict:
    """The structured report. Anything that could not be measured reliably is null."""
    a = analysis
    insufficient = quality == "Unusable" or bool({"no_person_detected"} & set(a.flags)) or (
        "body_obstructed" in a.flags and a.overall is None)
    issues = sorted(a.issues, key=lambda i: SEVERITY.get(i.get("severity"), 3))
    mistakes = list(dict.fromkeys(i["label"] for i in issues))
    recs = list(dict.fromkeys(i["cue"] for i in issues if i.get("cue")))
    if quality in ("Poor", "Unusable") or insufficient:
        recs += [f"For a better analysis next time: {REFILM_TIPS[t][0].lower()}{REFILM_TIPS[t][1:]}" for t in tips[:2]]

    if insufficient:
        status = "insufficient_quality"
    elif not recognised or a.overall is None or "generic_analysis" in a.flags or (a.reps_applicable and a.rep_count is None):
        status = "partial"
    else:
        status = "completed"

    form_score = None if insufficient or a.overall is None else int(round(a.overall / 10))
    posture = None if insufficient else (wording.get("posture_analysis") or _posture_fallback(a))
    report = {
        "exercise_name": exercise_name if recognised else None,
        "confidence": round(confidence, 2) if confidence else None,
        "repetitions": None if insufficient else a.rep_count,
        "form_score": form_score,
        "posture_analysis": posture,
        "mistakes": [] if insufficient else mistakes,
        "recommendations": recs if not insufficient else [REFILM_TIPS[t] for t in (tips or ["framing", "angle"])],
        "video_quality": quality,
        "analysis_status": status,
        # ---- details beyond the summary
        "variation": variation,
        "incomplete_repetitions": None if insufficient else a.incomplete_reps,
        "repetition_confidence": round(a.rep_confidence, 2) if a.reps_applicable and a.reps else None,
        "repetitions_applicable": a.reps_applicable,
        "strengths": [] if insufficient else a.strengths,
        "camera_view": a.view,
        "assessed": a.assessed,
        "not_assessed": a.not_assessed,
        "video_quality_issues": quality_problems,
        "visual_notes": [n["note"] for n in visual_notes],
        "scores_out_of_100": None if insufficient else a.scores,
    }
    if "hold_seconds" in a.metrics:
        report["hold_seconds"] = a.metrics["hold_seconds"]
    if "cadence_spm" in a.metrics:
        report["cadence_spm"] = a.metrics["cadence_spm"]
    if truncated:
        report["note"] = "Only the first part of a long video was analysed."
    return report


def _posture_fallback(a: Analysis) -> str | None:
    posture_issues = [i for i in a.issues if i["code"] not in ("short_peak", "short_rest", "inconsistent_rom", "partial_reps",
                                                                 "fast_eccentric", "rushed_tempo")]
    checked = [x for x in a.assessed if x not in ("range of motion", "tempo and control")]
    if not checked and not posture_issues:
        return None
    if posture_issues:
        text = "; ".join(f"{i['label'].lower()}" + (f" ({i['detail']})" if i.get("detail") else "") for i in posture_issues[:3])
        return text[0].upper() + text[1:] + "."
    return f"No problems found in {', '.join(checked)}."


# ---------------------------------------------------------------- WhatsApp messages

def client_message(report: dict, first_name: str, trainer_name: str, client_summary: str | None) -> str:
    r = report
    ex = r["exercise_name"] or "your exercise"
    if r["analysis_status"] == "insufficient_quality":
        tips = "\n".join(f"• {t}" for t in r["recommendations"][:3])
        return (f"Hi {first_name}, I watched your video but couldn't analyse your form reliably"
                f"{' (' + ', '.join(r['video_quality_issues'][:2]) + ')' if r['video_quality_issues'] else ''}.\n\n"
                f"To get a full analysis, please film it again:\n{tips}\n\nThen just send the new video here. 🎥")
    lines = [f"🏋️ *Your form check: {ex}*" + (f" ({r['variation']})" if r.get("variation") else "")]
    if r.get("repetitions") is not None:
        inc = r.get("incomplete_repetitions")
        lines.append(f"Reps: *{r['repetitions']}*" + (f" ({inc} incomplete)" if inc else ""))
    elif r.get("hold_seconds") is not None:
        lines.append(f"Hold: *{r['hold_seconds']:.0f} s*")
    elif r.get("cadence_spm"):
        lines.append(f"Cadence: *{r['cadence_spm']} steps/min*")
    elif r.get("repetitions_applicable"):
        lines.append("Reps: couldn't be counted reliably from this video")
    if r.get("form_score") is not None:
        lines.append(f"Form score: *{r['form_score']}/10*")
    if client_summary:
        lines.append(f"\n{client_summary}")
    if r.get("strengths"):
        lines.append("\n✅ *Doing well*\n" + "\n".join(f"• {s}" for s in r["strengths"][:2]))
    if r.get("mistakes"):
        lines.append("\n⚠️ *To work on*\n" + "\n".join(f"• {m}" for m in r["mistakes"][:3]))
    if r.get("recommendations"):
        lines.append("\n💡 *Tips*\n" + "\n".join(f"• {t}" for t in r["recommendations"][:3]))
    if not r.get("mistakes") and r.get("form_score") is not None:
        lines.append("\nNo form problems detected – great work! 💪")
    if r["analysis_status"] == "partial":
        missing = [x.split(" (")[0] for x in r.get("not_assessed", []) if not x.startswith("repetitions")]
        lines.append("\n_Some parts couldn't be checked from this angle" + (f" ({', '.join(missing[:2])})" if missing else "") + "._")
    lines.append(f"\n_Automated analysis – {trainer_name} will review it too._")
    return "\n".join(lines)


def trainer_message(report: dict, client_name: str, flags: list[str], comparison: dict | None, feedback: str,
                    folder: str, client_notified: bool, dashboard_link: str | None) -> str:
    r = report
    lines = [f"🎥 *AI analysis – {r['exercise_name'] or 'Unrecognised exercise'}*", f"Client: *{client_name}*"]
    if r.get("variation"):
        lines.append(f"Variation: {r['variation']}")
    if r.get("confidence") is not None:
        lines.append(f"Recognition confidence: {r['confidence']:.0%}")
    status = {"completed": "✅ completed", "partial": "🟡 partial", "insufficient_quality": "⛔ insufficient video quality"}
    lines.append(f"Status: {status.get(r['analysis_status'], r['analysis_status'])} · video quality {r['video_quality']}")
    if r.get("form_score") is not None:
        lines.append(f"Form score: *{r['form_score']}/10* (heuristic, please review)")
        names = {"posture": "Posture", "range_of_motion": "Range of motion", "stability": "Stability", "movement_control": "Movement control"}
        lines += [f"• {names.get(k, k)}: {v:.0f}%" for k, v in (r.get("scores_out_of_100") or {}).items()]
    if r.get("repetitions") is not None:
        lines.append(f"Reps: {r['repetitions']}" + (f" ({r['incomplete_repetitions']} incomplete)" if r.get("incomplete_repetitions") else "")
                     + f" · confidence {r['repetition_confidence']:.0%}")
    elif r.get("repetitions_applicable"):
        lines.append("Reps: not counted (unreliable from this video)")
    if r.get("hold_seconds") is not None:
        lines.append(f"Hold: {r['hold_seconds']:.0f} s")
    if r.get("cadence_spm"):
        lines.append(f"Cadence: {r['cadence_spm']} steps/min")
    if r.get("posture_analysis"):
        lines.append(f"\n*Posture:* {r['posture_analysis']}")
    if r.get("mistakes"):
        lines.append("\n*Mistakes*\n" + "\n".join(f"• {m}" for m in r["mistakes"][:5]))
    if r.get("strengths"):
        lines.append("\n*Strengths*\n" + "\n".join(f"• {s}" for s in r["strengths"]))
    if feedback:
        lines.append(f"\n{feedback}")
    if r.get("not_assessed"):
        lines.append("\n_Not assessed: " + "; ".join(r["not_assessed"][:4]) + "_")
    if comparison:
        d = comparison["overall_delta"]
        lines.append(f"\nVs {comparison['previous_date']}: {'+' if d >= 0 else ''}{d} points")
    shown = [f for f in flags if f not in ("generic_analysis",)]
    if shown:
        lines.append(f"\n⚠️ Check: {', '.join(f.replace('_', ' ') for f in shown)}")
    lines.append(f"\nSaved to {client_name} / Exercises / {folder}")
    lines.append("📲 The client has been sent their results on WhatsApp." if client_notified
                 else "The client has not been sent this analysis.")
    lines.append('Reply e.g. "that was a hammer curl, 10 reps" to correct it.')
    if dashboard_link:
        lines.append(dashboard_link)
    return "\n".join(lines)
