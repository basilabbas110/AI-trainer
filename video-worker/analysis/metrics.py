"""
Biomechanics from 2D pose: joint angles, repetition counting and heuristic scores.

IMPORTANT: scores are heuristics (model_version "heuristic-v1"). They are meant to be
validated against professional trainer assessments before being presented as reliable,
and every analysis is reviewable/overridable by the trainer.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from .pose import (
    L_ANKLE, L_ELBOW, L_HIP, L_KNEE, L_SHOULDER, L_WRIST,
    R_ANKLE, R_ELBOW, R_HIP, R_KNEE, R_SHOULDER, R_WRIST,
    PoseTrack,
)

VIS_MIN = 0.5


@dataclass
class Profile:
    """Which joint angle drives the movement and what good looks like."""
    family: str
    joint: str  # knee | hip | elbow
    good_bottom: float  # angle (deg) at or below which depth/ROM is full
    poor_bottom: float  # angle at which ROM score reaches ~40
    top_lockout: float  # angle expected at full extension
    rest_is_extended: bool = True  # start/end position extended (squat, bench) vs flexed (deadlift from floor)


PROFILES: dict[str, Profile] = {
    "squat": Profile("squat", "knee", good_bottom=95, poor_bottom=135, top_lockout=160),
    "lunge": Profile("lunge", "knee", good_bottom=100, poor_bottom=135, top_lockout=155),
    "leg_press": Profile("leg_press", "knee", good_bottom=95, poor_bottom=130, top_lockout=150),
    "hinge": Profile("hinge", "hip", good_bottom=95, poor_bottom=130, top_lockout=165, rest_is_extended=True),
    "press": Profile("press", "elbow", good_bottom=90, poor_bottom=120, top_lockout=160),
    "pull": Profile("pull", "elbow", good_bottom=80, poor_bottom=120, top_lockout=150),
}

FAMILY_BY_CATEGORY = {"squats": "squat", "lunge": "lunge", "machine": "leg_press", "hinge": "hinge", "press": "press", "pull": "pull"}


def family_for(exercise_name: str | None, category: str | None) -> str | None:
    n = (exercise_name or "").lower()
    for key, fam in [("leg press", "leg_press"), ("lunge", "lunge"), ("split squat", "lunge"), ("squat", "squat"),
                     ("deadlift", "hinge"), ("rdl", "hinge"), ("hip thrust", "hinge"), ("good morning", "hinge"),
                     ("bench", "press"), ("press", "press"), ("push", "press"), ("dip", "press"),
                     ("pull", "pull"), ("chin", "pull"), ("row", "pull"), ("curl", "pull")]:
        if key in n:
            return fam
    return FAMILY_BY_CATEGORY.get((category or "").lower())


# ---------------------------------------------------------------- geometry

def angle(a: np.ndarray, b: np.ndarray, c: np.ndarray) -> np.ndarray:
    """Angle ABC in degrees for arrays of 2D points (N, 2)."""
    ba, bc = a - b, c - b
    cos = np.sum(ba * bc, axis=1) / (np.linalg.norm(ba, axis=1) * np.linalg.norm(bc, axis=1) + 1e-9)
    return np.degrees(np.arccos(np.clip(cos, -1, 1)))


def _pts(track: PoseTrack, idx: int) -> np.ndarray:
    """Pixel-space xy so angles are not distorted by the frame aspect ratio."""
    xy = track.landmarks[:, idx, :2].copy()
    xy[:, 0] *= max(track.width, 1)
    xy[:, 1] *= max(track.height, 1)
    return xy


def _vis(track: PoseTrack, *idx: int) -> np.ndarray:
    v = np.nan_to_num(track.landmarks[:, list(idx), 3], nan=0.0)
    return v.min(axis=1)


JOINTS = {
    "knee": ((L_HIP, L_KNEE, L_ANKLE), (R_HIP, R_KNEE, R_ANKLE)),
    "hip": ((L_SHOULDER, L_HIP, L_KNEE), (R_SHOULDER, R_HIP, R_KNEE)),
    "elbow": ((L_SHOULDER, L_ELBOW, L_WRIST), (R_SHOULDER, R_ELBOW, R_WRIST)),
}


def joint_angles(track: PoseTrack, joint: str) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Returns (best-side angle, left angle, right angle); NaN where not visible."""
    (la, lb, lc), (ra, rb, rc) = JOINTS[joint]
    left = angle(_pts(track, la), _pts(track, lb), _pts(track, lc))
    right = angle(_pts(track, ra), _pts(track, rb), _pts(track, rc))
    lv, rv = _vis(track, la, lb, lc), _vis(track, ra, rb, rc)
    left[lv < VIS_MIN] = np.nan
    right[rv < VIS_MIN] = np.nan
    best = np.where(np.nan_to_num(lv) >= np.nan_to_num(rv), left, right)
    best = np.where(np.isnan(best), np.where(np.isnan(left), right, left), best)
    return best, left, right


def smooth(x: np.ndarray, k: int = 5) -> np.ndarray:
    """NaN-aware moving average with linear interpolation over short gaps."""
    x = x.astype(float).copy()
    idx = np.arange(len(x))
    good = ~np.isnan(x)
    if good.sum() < 2:
        return x
    x = np.interp(idx, idx[good], x[good])
    if k > 1 and len(x) >= k:
        x = np.convolve(np.pad(x, (k // 2, k - 1 - k // 2), mode="edge"), np.ones(k) / k, mode="valid")
    return x


def camera_view(track: PoseTrack) -> str:
    """'front' when shoulders are wide relative to the torso, 'side' when narrow."""
    ls, rs, lh = _pts(track, L_SHOULDER), _pts(track, R_SHOULDER), _pts(track, L_HIP)
    width = np.abs(ls[:, 0] - rs[:, 0])
    torso = np.linalg.norm(ls - lh, axis=1)
    ratio = np.nanmedian(width / (torso + 1e-9))
    if np.isnan(ratio):
        return "unknown"
    return "front" if ratio > 0.45 else "side" if ratio < 0.25 else "diagonal"


# ---------------------------------------------------------------- reps

@dataclass
class Rep:
    start: float
    bottom: float
    end: float
    bottom_angle: float
    top_angle: float


def count_reps(signal: np.ndarray, times: np.ndarray, min_amplitude: float = 25.0) -> tuple[list[Rep], float]:
    """
    Hysteresis counter. A repetition is an excursion from the 'high' zone (extended)
    into the 'low' zone (flexed) and back. Returns reps and the movement amplitude.
    """
    if np.all(np.isnan(signal)) or len(signal) < 5:
        return [], 0.0
    hi_ref, lo_ref = np.nanpercentile(signal, 90), np.nanpercentile(signal, 10)
    amp = float(hi_ref - lo_ref)
    if amp < min_amplitude:
        return [], amp
    hi_thr = lo_ref + 0.7 * amp
    lo_thr = lo_ref + 0.35 * amp
    reps: list[Rep] = []
    started_low = signal[0] < hi_thr
    state = "low" if started_low else "high"
    start_i, low_i = 0, (0 if started_low else None)
    for i, v in enumerate(signal):
        if state == "high":
            if v >= signal[start_i]:
                start_i = i  # last fully-extended frame before the descent
            if v <= lo_thr:
                state, low_i = "low", i
        else:
            if low_i is None or v < signal[low_i]:
                low_i = i
            if v >= hi_thr:
                # a completed extended→flexed→extended cycle (skip the initial rise when starting flexed)
                if not (started_low and not reps and start_i == 0 and signal[0] < lo_thr and low_i <= 1):
                    seg = signal[start_i : i + 1]
                    reps.append(Rep(float(times[start_i]), float(times[low_i]), float(times[i]), float(signal[low_i]), float(np.max(seg))))
                state, start_i, low_i = "high", i, None
    # Movements that start and finish flexed (e.g. deadlift from the floor) end without a final rise
    if started_low and state == "low" and low_i is not None and reps:
        seg = signal[start_i:]
        reps.append(Rep(float(times[start_i]), float(times[low_i]), float(times[-1]), float(signal[low_i]), float(np.max(seg))))
    return reps, amp


# ---------------------------------------------------------------- analysis

@dataclass
class Analysis:
    family: str | None
    view: str
    reps: list[Rep]
    rep_confidence: float
    scores: dict[str, float]
    overall: float | None
    strengths: list[str] = field(default_factory=list)
    issues: list[dict] = field(default_factory=list)
    flags: list[str] = field(default_factory=list)
    metrics: dict = field(default_factory=dict)


def _score(value: float, good: float, poor: float) -> float:
    """Linear map: value at `good` → 100, at `poor` → 40 (clipped 0..100)."""
    if np.isnan(value):
        return float("nan")
    t = (value - good) / (poor - good + 1e-9)
    return float(np.clip(100 - 60 * t, 0, 100))


def analyse(track: PoseTrack, family: str | None) -> Analysis:
    flags: list[str] = []
    duration = float(track.times[-1]) if len(track.times) else 0.0
    if track.detection_rate < 0.6:
        flags.append("body_obstructed")
    if duration < 2:
        flags.append("too_short")

    view = camera_view(track)
    profile = PROFILES.get(family or "")
    if profile is None:
        # Unknown movement: pick the joint that moves most
        best_joint, best_amp = "knee", -1.0
        for j in JOINTS:
            a, _, _ = joint_angles(track, j)
            if np.sum(~np.isnan(a)) > 5:
                amp = np.nanpercentile(a, 90) - np.nanpercentile(a, 10)
                if amp > best_amp:
                    best_joint, best_amp = j, amp
        profile = Profile("generic", best_joint, 90, 130, 160)
        flags.append("low_recognition_confidence")

    raw, left, right = joint_angles(track, profile.joint)
    visible_frac = float(np.mean(~np.isnan(raw))) if len(raw) else 0.0
    if visible_frac < 0.6:
        flags.append("poor_camera_angle")
    sig = smooth(raw)
    reps, amp = count_reps(sig, track.times)
    if amp < 25:
        flags.append("partial_reps")

    metrics: dict = {"joint": profile.joint, "amplitude_deg": round(amp, 1), "camera_view": view, "visible_fraction": round(visible_frac, 2)}
    issues: list[dict] = []
    strengths: list[str] = []
    scores: dict[str, float] = {}

    if reps:
        bottoms = np.array([r.bottom_angle for r in reps])
        tops = np.array([r.top_angle for r in reps])
        durations = np.array([r.end - r.start for r in reps])
        metrics.update(
            bottom_angles=[round(b, 1) for b in bottoms],
            mean_bottom_deg=round(float(bottoms.mean()), 1),
            bottom_std_deg=round(float(bottoms.std()), 1),
            mean_rep_seconds=round(float(durations.mean()), 2),
        )

        # Range of motion: depth vs target, penalised for inconsistency between reps
        rom = _score(float(np.median(bottoms)), profile.good_bottom, profile.poor_bottom) - max(0.0, float(bottoms.std()) - 5) * 2
        lockout = _score(-float(np.median(tops)), -profile.top_lockout, -(profile.top_lockout - 30))
        scores["range_of_motion"] = float(np.clip(0.8 * rom + 0.2 * lockout, 0, 100))
        for r in reps:
            if r.bottom_angle > profile.good_bottom + 20:
                issues.append({"label": "shallow repetition", "severity": "medium", "t_start": round(r.start, 2), "t_end": round(r.end, 2), "at": round(r.bottom, 2),
                               "detail": f"bottom angle {r.bottom_angle:.0f}° vs target ≤{profile.good_bottom:.0f}°"})
        if bottoms.std() > 10:
            issues.append({"label": "inconsistent depth", "severity": "low", "detail": f"depth varies by ±{bottoms.std():.0f}° between reps"})

        # Movement control: tempo consistency + smoothness (jerk)
        tempo_cv = float(durations.std() / (durations.mean() + 1e-9))
        dt = np.diff(track.times).mean() if len(track.times) > 1 else 1 / 15
        jerk = float(np.nanmean(np.abs(np.diff(sig, n=2)))) / (dt**2 + 1e-9) / 1000
        metrics.update(tempo_cv=round(tempo_cv, 2), jerk_index=round(jerk, 2))
        scores["movement_control"] = float(np.clip(100 - tempo_cv * 120 - max(0.0, jerk - 2) * 8, 0, 100))
        fast = durations < 1.2
        if fast.any():
            r = reps[int(np.argmax(fast))]
            issues.append({"label": "rushed tempo", "severity": "low", "t_start": round(r.start, 2), "t_end": round(r.end, 2),
                           "detail": f"{int(fast.sum())} rep(s) under 1.2 s"})

        # Left/right symmetry (both sides visible)
        both = ~np.isnan(left) & ~np.isnan(right)
        if both.sum() > 10 and view != "side":
            asym = float(np.nanmedian(np.abs(left[both] - right[both])))
            metrics["left_right_diff_deg"] = round(asym, 1)
            if asym > 15:
                issues.append({"label": "left/right asymmetry", "severity": "medium", "detail": f"sides differ by ~{asym:.0f}°"})
    else:
        flags.append("no_reps_detected")

    # Stability: wobble of the hip centre around its smooth path, foot movement, and
    # (front view only) lateral drift — all normalised by torso length.
    hips = (_pts(track, L_HIP) + _pts(track, R_HIP)) / 2
    feet = (_pts(track, L_ANKLE) + _pts(track, R_ANKLE)) / 2
    torso = np.nanmedian(np.linalg.norm(_pts(track, L_SHOULDER) - _pts(track, L_HIP), axis=1))
    if not np.isnan(torso) and torso > 0 and np.sum(~np.isnan(hips[:, 0])) > 10:
        hx = hips[:, 0]
        wobble = float(np.nanstd(hx - smooth(hx, 9)) / torso)
        foot_move = float(np.nanstd(feet[:, 0]) / torso) if np.sum(~np.isnan(feet[:, 0])) > 10 else 0.0
        drift = float(np.nanstd(hx) / torso) if view == "front" else 0.0
        metrics.update(hip_wobble=round(wobble, 3), foot_movement=round(foot_move, 3), lateral_drift=round(drift, 3))
        allowed_feet = 0.3 if family == "lunge" else 0.06
        penalty = wobble * 900 + max(0.0, foot_move - allowed_feet) * 300 + max(0.0, drift - 0.08) * 300
        scores["stability"] = float(np.clip(100 - penalty, 0, 100))
        if foot_move > allowed_feet * 2:
            issues.append({"label": "feet shifting", "severity": "low", "detail": "foot position changes during the set"})

    # Posture checks that depend on family and view
    posture = 100.0
    if family in ("squat", "lunge", "leg_press") and reps:
        if view in ("front", "diagonal"):
            lk, rk, la, ra = _pts(track, L_KNEE), _pts(track, R_KNEE), _pts(track, L_ANKLE), _pts(track, R_ANKLE)
            valgus_events = []
            for r in reps:
                i = int(np.argmin(np.abs(track.times - r.bottom)))
                knee_w, ankle_w = abs(lk[i, 0] - rk[i, 0]), abs(la[i, 0] - ra[i, 0])
                if ankle_w > 0 and knee_w / ankle_w < 0.85:
                    valgus_events.append((r, knee_w / ankle_w))
            if valgus_events:
                posture -= 12 * min(3, len(valgus_events))
                r, ratio = valgus_events[0]
                issues.append({"label": "knees caving in (valgus)", "severity": "medium", "t_start": round(r.start, 2), "t_end": round(r.end, 2), "at": round(r.bottom, 2),
                               "detail": f"knee width {ratio:.0%} of ankle width at the bottom in {len(valgus_events)} rep(s)"})
        if view in ("side", "diagonal") and family == "squat":
            sh, hp = _pts(track, L_SHOULDER), _pts(track, L_HIP)
            leans = []
            for r in reps:
                i = int(np.argmin(np.abs(track.times - r.bottom)))
                v = sh[i] - hp[i]
                leans.append(np.degrees(np.arctan2(abs(v[0]), abs(v[1]) + 1e-9)))
            lean = float(np.nanmedian(leans))
            metrics["torso_lean_deg"] = round(lean, 1)
            if lean > 50:
                posture -= 15
                issues.append({"label": "excessive forward lean", "severity": "medium", "detail": f"torso ~{lean:.0f}° from vertical at the bottom"})
    if family == "hinge" and reps:
        tops = np.array([r.top_angle for r in reps])
        if np.median(tops) < 160:
            posture -= 10
            issues.append({"label": "incomplete hip lockout", "severity": "low", "detail": f"hips reach ~{np.median(tops):.0f}° at the top"})
        flags.append("spine_not_assessed")  # 2D pose cannot reliably judge spinal flexion
    if family == "press" and reps and view in ("front", "diagonal"):
        posture -= 0  # bar path/elbow flare need wrist tracking under load; left to the trainer
    scores["posture"] = float(np.clip(posture, 0, 100))

    # Positive feedback grounded in the numbers
    if scores.get("stability", 0) >= 85:
        strengths.append("stable base with little side-to-side sway")
    if scores.get("movement_control", 0) >= 80:
        strengths.append("consistent, controlled tempo")
    if scores.get("range_of_motion", 0) >= 85:
        strengths.append("full range of motion")
    if reps and len(reps) >= 3 and metrics.get("bottom_std_deg", 99) <= 6:
        strengths.append("very consistent depth across reps")

    weights = {"posture": 0.3, "range_of_motion": 0.3, "stability": 0.2, "movement_control": 0.2}
    valid = {k: v for k, v in scores.items() if not np.isnan(v)}
    overall = None
    if valid and reps:
        overall = round(sum(valid[k] * weights[k] for k in valid) / sum(weights[k] for k in valid), 1)

    rep_conf = 0.0
    if reps:
        rep_conf = float(np.clip(min(visible_frac, track.detection_rate) * min(1.0, amp / 45), 0, 1))
        if rep_conf < 0.6:
            flags.append("low_rep_confidence")

    return Analysis(
        family=family, view=view, reps=reps, rep_confidence=round(rep_conf, 3),
        scores={k: round(v, 1) for k, v in valid.items()}, overall=overall,
        strengths=strengths, issues=issues, flags=sorted(set(flags)), metrics=metrics,
    )
