"""
Biomechanics from 2D pose: joint angles, repetition counting, form checks and heuristic scores.

Principles
- Every number comes from MediaPipe landmarks; nothing is estimated from the exercise name.
- A check only runs when the joints it needs are visible from a camera angle that can judge it.
  Otherwise it is listed in `not_assessed` instead of being guessed.
- Scores are heuristics (see MODEL_VERSION in worker.py) and are reviewable by the trainer.
"""
from __future__ import annotations

import warnings
from dataclasses import dataclass, field

import numpy as np

from .pose import (
    L_ANKLE, L_ELBOW, L_HIP, L_KNEE, L_SHOULDER, L_WRIST, NOSE,
    R_ANKLE, R_ELBOW, R_HIP, R_KNEE, R_SHOULDER, R_WRIST,
    PoseTrack,
)

# Frames without a person are NaN by design; numpy's empty-slice warnings are expected noise.
warnings.filterwarnings("ignore", message="(Mean of empty slice|All-NaN slice encountered|Degrees of freedom <= 0)")

VIS_MIN = 0.5
MIN_REP_SECONDS = 0.35         # shorter excursions are jitter, not repetitions
REP_RELIABLE = 0.45            # below this rep confidence the count is not reported


# ================================================================ profiles

@dataclass
class Profile:
    """Which angle drives the movement, what full range looks like, and how to phrase misses."""
    family: str
    signal: str                 # knee | hip | elbow | shoulder | arm_spread
    rest_high: bool             # start/finish position is the larger angle
    peak_good: float            # angle at the turnaround for full range of motion
    peak_poor: float            # angle at which the ROM score has dropped to ~40
    rest_good: float            # angle expected back at the start position
    peak_miss: str              # mistake when the turnaround is short
    peak_cue: str
    rest_miss: str              # mistake when the start position is not reached again
    rest_cue: str
    ecc_to_peak: bool = True    # the lowering (eccentric) phase is start → turnaround
    min_amp: float = 25.0
    bilateral: bool = True      # both sides do the same thing (symmetry is meaningful)
    standing: bool = True


PROFILES: dict[str, Profile] = {
    "squat": Profile("squat", "knee", True, 95, 135, 160,
                     "Not squatting deep enough", "Sit down until your thighs are at least parallel to the floor",
                     "Not standing up fully between reps", "Stand all the way up and squeeze your glutes at the top"),
    "lunge": Profile("lunge", "knee", True, 100, 135, 155,
                     "Shallow lunge", "Lower until your front thigh is about parallel to the floor",
                     "Not returning to standing", "Push back up to a full standing position each rep", bilateral=False),
    "leg_press": Profile("leg_press", "knee", True, 95, 130, 150,
                         "Partial leg press range", "Lower the sled until your knees reach about 90°",
                         "Not extending the legs at the top", "Press until your legs are straight but not locked", standing=False),
    "hinge": Profile("hinge", "hip", True, 95, 130, 165,
                     "Not hinging deep enough", "Push your hips back further while keeping your back flat",
                     "Incomplete hip lockout", "Finish each rep standing tall with your hips fully extended"),
    "bench_press": Profile("bench_press", "elbow", True, 90, 120, 155,
                           "Not lowering the bar far enough", "Lower the bar under control to your lower chest",
                           "Not locking out the press", "Press until your arms are straight at the top", standing=False, min_amp=30),
    "overhead_press": Profile("overhead_press", "elbow", True, 90, 120, 160,
                              "Not lowering to shoulder level", "Bring the weight down to about chin/shoulder height",
                              "Incomplete lockout overhead", "Press until your arms are fully straight overhead", min_amp=30),
    "push_up": Profile("push_up", "elbow", True, 95, 130, 150,
                       "Not going low enough", "Lower your chest until your elbows reach about 90°",
                       "Not pushing all the way up", "Straighten your arms fully at the top of each push-up", standing=False, min_amp=30),
    "pull_up": Profile("pull_up", "elbow", True, 70, 110, 150,
                       "Not pulling high enough", "Pull until your chin clears the bar",
                       "Not reaching a full hang", "Lower all the way to straight arms between reps", ecc_to_peak=False, min_amp=30),
    "lat_pulldown": Profile("lat_pulldown", "elbow", True, 75, 110, 150,
                            "Not pulling the bar low enough", "Pull the bar down to your upper chest",
                            "Not letting the arms extend at the top", "Let your arms straighten fully overhead between reps",
                            ecc_to_peak=False, standing=False, min_amp=30),
    "row": Profile("row", "elbow", True, 80, 120, 150,
                   "Short pull", "Row until your elbows pass your torso",
                   "Not extending the arms between reps", "Let your arms straighten fully between reps", ecc_to_peak=False, min_amp=30),
    "curl": Profile("curl", "elbow", True, 55, 90, 150,
                    "Not curling to the top", "Curl until your forearms are close to vertical",
                    "Incomplete extension", "Lower the weight until your arms are fully straight", ecc_to_peak=False, min_amp=40),
    "tricep_pushdown": Profile("tricep_pushdown", "elbow", False, 160, 135, 100,
                               "Not locking the arms out", "Push down until your elbows are fully straight",
                               "Cutting the top of the movement short", "Let your forearms come up to about 90° each rep",
                               ecc_to_peak=False, min_amp=30),
    "lateral_raise": Profile("lateral_raise", "shoulder", False, 80, 55, 30,
                             "Not raising the arms high enough", "Raise your arms to shoulder height",
                             "Not lowering the arms fully", "Lower your arms back down to your sides each rep",
                             ecc_to_peak=False, min_amp=30),
    "chest_fly": Profile("chest_fly", "arm_spread", True, 45, 80, 120,
                         "Not bringing the hands together", "Bring your hands together in front of your chest",
                         "Short stretch", "Open your arms wide until you feel a stretch across your chest",
                         ecc_to_peak=False, standing=False, min_amp=30),
}
ISOMETRIC = {"plank"}
CYCLIC = {"running"}


# ================================================================ geometry

def angle(a: np.ndarray, b: np.ndarray, c: np.ndarray) -> np.ndarray:
    """Angle ABC in degrees for arrays of 2D points (N, 2)."""
    ba, bc = a - b, c - b
    cos = np.sum(ba * bc, axis=1) / (np.linalg.norm(ba, axis=1) * np.linalg.norm(bc, axis=1) + 1e-9)
    return np.degrees(np.arccos(np.clip(cos, -1, 1)))


def _pts(track: PoseTrack, idx: int, masked: bool = False) -> np.ndarray:
    """Pixel-space xy so angles are not distorted by the frame aspect ratio."""
    xy = track.landmarks[:, idx, :2].copy()
    xy[:, 0] *= max(track.width, 1)
    xy[:, 1] *= max(track.height, 1)
    if masked:
        xy[_vis(track, idx) < VIS_MIN] = np.nan
    return xy


def _vis(track: PoseTrack, *idx: int) -> np.ndarray:
    v = np.nan_to_num(track.landmarks[:, list(idx), 3], nan=0.0)
    return v.min(axis=1)


def _mid(track: PoseTrack, a: int, b: int) -> np.ndarray:
    """Midpoint of a left/right pair, using whichever side is visible."""
    with np.errstate(all="ignore"):
        return np.nanmean(np.stack([_pts(track, a, True), _pts(track, b, True)]), axis=0)


SIDES = {
    "knee": ((L_HIP, L_KNEE, L_ANKLE), (R_HIP, R_KNEE, R_ANKLE)),
    "hip": ((L_SHOULDER, L_HIP, L_KNEE), (R_SHOULDER, R_HIP, R_KNEE)),
    "elbow": ((L_SHOULDER, L_ELBOW, L_WRIST), (R_SHOULDER, R_ELBOW, R_WRIST)),
    "shoulder": ((L_HIP, L_SHOULDER, L_ELBOW), (R_HIP, R_SHOULDER, R_ELBOW)),
    "body_line": ((L_SHOULDER, L_HIP, L_ANKLE), (R_SHOULDER, R_HIP, R_ANKLE)),
}


def joint_angles(track: PoseTrack, joint: str) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Returns (best-side angle, left angle, right angle); NaN where not visible."""
    if joint == "arm_spread":
        mid = _mid(track, L_SHOULDER, R_SHOULDER)
        a = angle(_pts(track, L_WRIST), mid, _pts(track, R_WRIST))
        a[_vis(track, L_WRIST, R_WRIST, L_SHOULDER, R_SHOULDER) < VIS_MIN] = np.nan
        return a, a.copy(), a.copy()
    (la, lb, lc), (ra, rb, rc) = SIDES[joint]
    left = angle(_pts(track, la), _pts(track, lb), _pts(track, lc))
    right = angle(_pts(track, ra), _pts(track, rb), _pts(track, rc))
    lv, rv = _vis(track, la, lb, lc), _vis(track, ra, rb, rc)
    left[lv < VIS_MIN] = np.nan
    right[rv < VIS_MIN] = np.nan
    best = np.where(lv >= rv, left, right)
    best = np.where(np.isnan(best), np.where(np.isnan(left), right, left), best)
    return best, left, right


def near_side(track: PoseTrack, *pairs: tuple[int, int]) -> int:
    """0 for left, 1 for right: the side whose landmarks are more visible overall."""
    lv = np.mean([_vis(track, p[0]).mean() for p in pairs])
    rv = np.mean([_vis(track, p[1]).mean() for p in pairs])
    return 0 if lv >= rv else 1


def smooth(x: np.ndarray, k: int = 5) -> np.ndarray:
    """NaN-aware moving average with linear interpolation over gaps."""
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
    ls, rs = _pts(track, L_SHOULDER, True), _pts(track, R_SHOULDER, True)
    torso = np.linalg.norm(_mid(track, L_SHOULDER, R_SHOULDER) - _mid(track, L_HIP, R_HIP), axis=1)
    with np.errstate(all="ignore"):
        ratio = np.nanmedian(np.abs(ls[:, 0] - rs[:, 0]) / (torso + 1e-9))
    if np.isnan(ratio):
        return "unknown"
    return "front" if ratio > 0.45 else "side" if ratio < 0.25 else "diagonal"


def facing(track: PoseTrack) -> float:
    """+1 if the person faces right in the image, -1 if left (from nose vs shoulders)."""
    with np.errstate(all="ignore"):
        d = np.nanmedian(_pts(track, NOSE, True)[:, 0] - _mid(track, L_SHOULDER, R_SHOULDER)[:, 0])
    return 1.0 if np.isnan(d) or d >= 0 else -1.0


def torso_lean(track: PoseTrack) -> np.ndarray:
    """Degrees from vertical; + = leaning forward (towards the face), - = leaning back."""
    v = _mid(track, L_SHOULDER, R_SHOULDER) - _mid(track, L_HIP, R_HIP)
    return np.degrees(np.arctan2(v[:, 0], -v[:, 1])) * facing(track)


def torso_length(track: PoseTrack) -> float:
    with np.errstate(all="ignore"):
        return float(np.nanmedian(np.linalg.norm(_mid(track, L_SHOULDER, R_SHOULDER) - _mid(track, L_HIP, R_HIP), axis=1)))


def _rng(x: np.ndarray, lo: float = 5, hi: float = 95) -> float:
    x = x[~np.isnan(x)]
    return float(np.percentile(x, hi) - np.percentile(x, lo)) if len(x) > 5 else float("nan")


def _at(times: np.ndarray, t: float) -> int:
    return int(np.argmin(np.abs(times - t)))


# ================================================================ repetitions

@dataclass
class Rep:
    start: float         # leaves the start position
    peak: float          # turnaround (bottom of a squat, top of a curl)
    end: float           # back in the start position
    peak_angle: float
    rest_angle: float    # angle in the start position
    rest_t: float = 0.0  # time of the start-position frame used for checks
    swapped: bool = False  # the set starts at the turnaround (e.g. deadlift from the floor)
    full_peak: bool = True
    full_rest: bool = True

    @property
    def complete(self) -> bool:
        return self.full_peak and self.full_rest

    def phase(self, toward_peak: bool) -> tuple[float, float]:
        """Time window moving towards the turnaround (True) or back to the start position (False)."""
        if not self.swapped:
            return (self.start, self.peak) if toward_peak else (self.peak, self.end)
        return (self.rest_t, self.end) if toward_peak else (self.start, self.rest_t)

    def eccentric(self, prof: "Profile") -> tuple[float, float]:
        return self.phase(prof.ecc_to_peak)

    def concentric(self, prof: "Profile") -> tuple[float, float]:
        return self.phase(not prof.ecc_to_peak)

    def to_json(self) -> dict:
        return {"start": round(self.start, 2), "peak": round(self.peak, 2), "end": round(self.end, 2),
                "peak_angle": round(self.peak_angle, 1), "rest_angle": round(self.rest_angle, 1), "complete": self.complete}


@dataclass
class RepResult:
    reps: list[Rep]
    partials: list[dict]          # dips that started a rep but never reached the turnaround
    amplitude: float
    start_position: dict
    unfinished: dict | None       # the video ended mid-rep


def count_reps(sig: np.ndarray, times: np.ndarray, prof: Profile) -> RepResult:
    """
    Phase-based counter with hysteresis.

    The angle is split into a rest zone (start/finish position), a turnaround zone and a
    middle band. A repetition is one excursion from the rest zone into the turnaround zone
    and back; wobbles inside a zone can never be counted twice. An excursion that goes
    well into the middle band and returns without reaching the turnaround is an
    incomplete (partial) repetition.
    """
    empty = RepResult([], [], 0.0, {"position": "unknown"}, None)
    if len(sig) < 5 or np.all(np.isnan(sig)):
        return empty
    o = sig if prof.rest_high else -sig  # oriented: rest is always "high"
    hi_ref, lo_ref = float(np.nanpercentile(o, 95)), float(np.nanpercentile(o, 5))
    amp = hi_ref - lo_ref
    if amp < prof.min_amp:
        empty.amplitude = amp
        empty.start_position = {"position": "static", "angle": round(float(np.nanmedian(sig[: max(3, len(sig) // 10)])), 1)}
        return RepResult([], [], amp, empty.start_position, None)
    hi_thr, lo_thr = lo_ref + 0.7 * amp, lo_ref + 0.35 * amp
    zone = np.where(o >= hi_thr, "R", np.where(o <= lo_thr, "P", "M"))  # Rest / Peak / Middle

    runs: list[tuple[str, int, int]] = []
    for i, z in enumerate(zone):
        if runs and runs[-1][0] == z:
            runs[-1] = (z, runs[-1][1], i)
        else:
            runs.append((z, i, i))
    # Rest is the profile's start position unless the video clearly starts and ends at the
    # other end (e.g. deadlifts from the floor, presses that start at the shoulders).
    rest, turn = "R", "P"
    ends = [r[0] for r in runs if r[0] != "M"]
    if ends and ends[0] == ends[-1] == "P" and ends.count("P") > ends.count("R"):
        rest, turn = "P", "R"

    def extreme(i0: int, i1: int) -> int:
        seg = o[i0 : i1 + 1]
        return i0 + int(np.argmin(seg) if turn == "P" else np.argmax(seg))

    rest_idx = [k for k, r in enumerate(runs) if r[0] == rest]
    head = np.nanmedian(sig[: max(3, int(0.5 / max(np.diff(times).mean(), 1e-3)))])
    start_position = {
        "position": "start_position" if zone[0] == rest else "mid_movement" if zone[0] == "M" else "turnaround",
        "angle": round(float(head), 1),
        "movement_starts_at": round(float(times[runs[rest_idx[0]][2]]), 2) if rest_idx else None,
    }

    reps: list[Rep] = []
    partials: list[dict] = []
    for a, b in zip(rest_idx, rest_idx[1:]):
        i0, i1 = runs[a][2], runs[b][1]  # last frame at rest → first frame back at rest
        between = {r[0] for r in runs[a + 1 : b]}
        if times[i1] - times[i0] < MIN_REP_SECONDS:
            continue
        pk = extreme(i0, i1)
        if turn in between:
            # The profile's turnaround is always the low-o extreme and its start position the high-o one,
            # whichever of the two the set happens to start from.
            r0, r1 = runs[a][1], runs[a][2]
            other = r0 + int(np.argmax(o[r0 : r1 + 1]) if rest == "R" else np.argmin(o[r0 : r1 + 1]))
            p_i, s_i = (pk, other) if rest == "R" else (other, pk)
            reps.append(Rep(float(times[i0]), float(times[p_i]), float(times[i1]), float(sig[p_i]), float(sig[s_i]),
                            rest_t=float(times[s_i]), swapped=rest == "P"))
        else:
            depth = abs(o[pk] - (hi_ref if rest == "R" else lo_ref)) / amp
            if depth >= 0.4:
                partials.append({"t_start": round(float(times[i0]), 2), "t_end": round(float(times[i1]), 2),
                                 "angle": round(float(sig[pk]), 1), "depth": round(depth, 2)})
    unfinished = None
    if rest_idx and any(r[0] == turn for r in runs[rest_idx[-1] + 1 :]):
        i0 = runs[rest_idx[-1]][2]
        unfinished = {"t_start": round(float(times[i0]), 2), "angle": round(float(sig[extreme(i0, len(o) - 1)]), 1)}
    elif not rest_idx:
        return RepResult([], [], amp, start_position, None)

    # Range-of-motion targets per rep (in the profile's own angle units)
    for r in reps:
        r.full_peak = _score(r.peak_angle, prof.peak_good, prof.peak_poor) >= 70
        rest_poor = prof.rest_good - 30 if prof.rest_high else prof.rest_good + 30
        r.full_rest = _score(r.rest_angle, prof.rest_good, rest_poor) >= 70
    return RepResult(reps, partials, amp, start_position, unfinished)


def rep_confidence(track: PoseTrack, raw: np.ndarray, sig: np.ndarray, res: RepResult, prof: Profile) -> float:
    if not res.reps:
        return 0.0
    visible = float(np.mean(~np.isnan(raw)))
    amp_factor = float(np.clip(res.amplitude / (prof.min_amp * 1.8), 0, 1))
    durations = np.array([r.end - r.start for r in res.reps])
    cv = float(durations.std() / (durations.mean() + 1e-9)) if len(durations) > 1 else 0.2
    regularity = 1.0 - float(np.clip(cv - 0.3, 0, 0.6))
    good = ~np.isnan(raw)
    noise = float(np.std(raw[good] - sig[good]) / (res.amplitude + 1e-9)) if good.sum() > 5 else 1.0
    noise_factor = 1.0 - float(np.clip(noise - 0.05, 0, 0.5))
    return float(np.clip(min(visible, track.detection_rate) ** 0.8 * amp_factor * regularity * noise_factor, 0, 1))


# ================================================================ analysis

@dataclass
class Analysis:
    family: str | None
    view: str
    reps: list[Rep]
    rep_count: int | None          # None when the count is not reliable
    rep_confidence: float
    incomplete_reps: int | None
    scores: dict[str, float]
    overall: float | None
    strengths: list[str] = field(default_factory=list)
    issues: list[dict] = field(default_factory=list)
    flags: list[str] = field(default_factory=list)
    metrics: dict = field(default_factory=dict)
    assessed: list[str] = field(default_factory=list)
    not_assessed: list[str] = field(default_factory=list)
    reps_applicable: bool = True


def _score(value: float, good: float, poor: float) -> float:
    """Linear map: value at `good` → 100, at `poor` → 40 (clipped 0..100). Works in either direction."""
    if value is None or np.isnan(value):
        return float("nan")
    t = (value - good) / (poor - good + 1e-9)
    return float(np.clip(100 - 60 * t, 0, 100))


def _issue(code: str, label: str, cue: str, severity: str = "medium", detail: str | None = None, **times) -> dict:
    d = {"code": code, "label": label, "severity": severity, "cue": cue}
    if detail:
        d["detail"] = detail
    d.update({k: round(float(v), 2) for k, v in times.items() if v is not None})
    return d


class _Ctx:
    """Shared state for the form checks of one video."""

    def __init__(self, track: PoseTrack, prof: Profile | None, reps: list[Rep], view: str):
        self.track, self.prof, self.reps, self.view = track, prof, reps, view
        self.issues: list[dict] = []
        self.assessed: list[str] = []
        self.not_assessed: list[str] = []
        self.posture = 100.0
        self.metrics: dict = {}

    def frames(self, which: str = "peak") -> list[int]:
        return [_at(self.track.times, getattr(r, which)) for r in self.reps]

    def during_reps(self) -> np.ndarray:
        m = np.zeros(len(self.track.times), bool)
        for r in self.reps:
            m |= (self.track.times >= r.start) & (self.track.times <= r.end)
        return m if m.any() else np.ones(len(self.track.times), bool)

    def add(self, penalty: float, issue: dict):
        self.posture -= penalty
        self.issues.append(issue)

    def skip(self, what: str, why: str):
        self.not_assessed.append(f"{what} ({why})")


# ---------------------------------------------------------------- form checks

def _check_swing(c: _Ctx, limit: float, label: str, cue: str):
    """Torso moving back and forth during the set (momentum)."""
    lean = torso_lean(c.track)
    m = c.during_reps()
    rng = _rng(lean[m])
    if np.isnan(rng):
        c.skip("body swing", "torso not visible")
        return
    c.metrics["torso_swing_deg"] = round(rng, 1)
    c.assessed.append("torso stability")
    if rng > limit:
        c.add(min(30, (rng - limit) * 1.5 + 15), _issue("body_swing", label, cue, "medium" if rng > limit * 1.6 else "low",
                                                     f"torso moves ~{rng:.0f}° during the set"))


def _check_lean_back(c: _Ctx, limit: float):
    lean = torso_lean(c.track)
    pk = [lean[i] for i in c.frames("peak") + c.frames("rest_t") if not np.isnan(lean[i])]
    if not pk or c.view == "front":
        c.skip("back position", "needs a side view")
        return
    back = -float(np.min(pk))
    c.metrics["max_lean_back_deg"] = round(back, 1)
    c.assessed.append("back position")
    if back > limit:
        c.add(15, _issue("lean_back", "Leaning back / arching the lower back", "Brace your core and squeeze your glutes so your ribs stay down",
                         "medium", f"torso leans back ~{back:.0f}°"))


def _check_elbow_drift(c: _Ctx, limit: float, label: str, cue: str):
    """Upper arm should stay still relative to the torso (curls, pushdowns)."""
    if c.view == "front":
        c.skip("elbow position", "needs a side or 45° view")
        return
    s = near_side(c.track, (L_ELBOW, R_ELBOW), (L_SHOULDER, R_SHOULDER))
    _, left, right = joint_angles(c.track, "shoulder")
    arm = (left, right)[s]
    m = c.during_reps()
    rng = _rng(arm[m])
    if np.isnan(rng):
        c.skip("elbow position", "elbow not visible")
        return
    sh, el = _pts(c.track, (L_SHOULDER, R_SHOULDER)[s], True), _pts(c.track, (L_ELBOW, R_ELBOW)[s], True)
    fwd = (el[:, 0] - sh[:, 0]) * facing(c.track)
    pk, st = c.frames("peak"), c.frames("rest_t")
    with np.errstate(all="ignore"):
        direction = "forward" if np.nanmedian(fwd[pk]) - np.nanmedian(fwd[st]) > 0 else "backward"
    c.metrics["upper_arm_travel_deg"] = round(rng, 1)
    c.assessed.append("elbow position")
    if rng > limit:
        c.add(min(30, (rng - limit) + 15), _issue("elbow_drift", label.format(direction=direction), cue,
                                               "medium" if rng > limit * 1.5 else "low", f"upper arm moves ~{rng:.0f}° {direction}"))


def _check_body_line(c: _Ctx, frames: list[int] | None = None):
    """Shoulder–hip–ankle line for push-ups and planks. Returns the median line angle."""
    if c.view == "front":
        c.skip("body line / hip position", "needs a side view")
        return None
    s = near_side(c.track, (L_HIP, R_HIP), (L_ANKLE, R_ANKLE))
    _, left, right = joint_angles(c.track, "body_line")
    line = (left, right)[s]
    sh = _pts(c.track, (L_SHOULDER, R_SHOULDER)[s])
    hp = _pts(c.track, (L_HIP, R_HIP)[s])
    an = _pts(c.track, (L_ANKLE, R_ANKLE)[s])
    # + when the hips are below the shoulder–ankle line (sag), - when above (pike); y grows downwards
    t = np.clip(np.sum((hp - sh) * (an - sh), axis=1) / (np.sum((an - sh) ** 2, axis=1) + 1e-9), 0, 1)
    proj = sh + (an - sh) * t[:, None]
    sag = (hp[:, 1] - proj[:, 1])
    idx = np.array(frames) if frames else np.where(~np.isnan(line))[0]
    if len(idx) == 0 or np.all(np.isnan(line[idx])):
        c.skip("body line / hip position", "hips or ankles not visible")
        return None
    med = float(np.nanmedian(line[idx]))
    sag_dir = float(np.nanmedian(sag[idx]))
    c.metrics["body_line_deg"] = round(med, 1)
    c.assessed.append("body line / hip position")
    dev = 180 - med
    if dev > 15:
        if sag_dir > 0:
            c.add(min(35, dev), _issue("hip_sag", "Hips sagging", "Squeeze your glutes and brace your abs to keep a straight line from head to heels",
                                       "high" if dev > 30 else "medium", f"body line ~{med:.0f}° (straight = 180°)"))
        else:
            c.add(min(30, dev * 0.8), _issue("hip_pike", "Hips too high (piking)", "Lower your hips until your body forms a straight line",
                                             "medium" if dev > 25 else "low", f"body line ~{med:.0f}° (straight = 180°)"))
    return med


def _check_symmetry(c: _Ctx, left: np.ndarray, right: np.ndarray, what: str):
    if not (c.prof and c.prof.bilateral):
        return
    if c.view == "side":
        c.skip("left/right symmetry", "needs a front view")
        return
    both = ~np.isnan(left) & ~np.isnan(right)
    if both.sum() <= 10:
        c.skip("left/right symmetry", "both sides not visible")
        return
    asym = float(np.nanmedian(np.abs(left[both] - right[both])))
    c.metrics["left_right_diff_deg"] = round(asym, 1)
    c.assessed.append("left/right symmetry")
    if asym > 15:
        c.add(10, _issue("asymmetry", f"Uneven {what} (left vs right)", "Move both sides together; slow down and match the range on each side",
                         "medium" if asym > 25 else "low", f"sides differ by ~{asym:.0f}°"))


def _check_valgus(c: _Ctx):
    if c.view == "side":
        c.skip("knee alignment", "needs a front view")
        return
    lk, rk, la, ra = (_pts(c.track, i, True) for i in (L_KNEE, R_KNEE, L_ANKLE, R_ANKLE))
    events = []
    for r, i in zip(c.reps, c.frames("peak")):
        knee_w, ankle_w = abs(lk[i, 0] - rk[i, 0]), abs(la[i, 0] - ra[i, 0])
        if not np.isnan(knee_w) and ankle_w > 0 and knee_w / ankle_w < 0.85:
            events.append((r, knee_w / ankle_w))
    c.assessed.append("knee alignment")
    if events:
        r, ratio = events[0]
        c.add(12 * min(3, len(events)), _issue("knee_valgus", "Knees caving inwards", "Push your knees out over your toes",
                                               "medium", f"knee width {ratio:.0%} of ankle width at the bottom in {len(events)} rep(s)",
                                               t_start=r.start, t_end=r.end, at=r.peak))


def _check_forward_lean(c: _Ctx, limit: float, label: str, cue: str):
    if c.view == "front":
        c.skip("torso angle", "needs a side view")
        return
    lean = torso_lean(c.track)
    vals = [lean[i] for i in c.frames("peak") if not np.isnan(lean[i])]
    if not vals:
        c.skip("torso angle", "torso not visible")
        return
    v = float(np.median(vals))
    c.metrics["torso_lean_deg"] = round(v, 1)
    c.assessed.append("torso angle")
    if v > limit:
        c.add(15, _issue("forward_lean", label, cue, "medium", f"torso ~{v:.0f}° from vertical at the bottom"))


def _check_elbow_bend(c: _Ctx, lo: float, label: str, cue: str, vary_limit: float | None = None):
    """Elbow angle in movements where the elbow should stay (nearly) fixed: raises and flys."""
    ang, _, _ = joint_angles(c.track, "elbow")
    vals = [ang[i] for i in c.frames("peak") if not np.isnan(ang[i])]
    if not vals:
        c.skip("elbow angle", "elbows not visible")
        return
    pk = float(np.median(vals))
    c.metrics["elbow_angle_at_peak_deg"] = round(pk, 1)
    c.assessed.append("elbow angle")
    if pk < lo:
        c.add(12, _issue("elbow_bend", label, cue, "low", f"elbows ~{pk:.0f}° at the top"))
    if vary_limit is not None:
        rng = _rng(ang[c.during_reps()])
        c.metrics["elbow_angle_range_deg"] = round(rng, 1)
        if rng > vary_limit:
            c.add(15, _issue("pressing", "Bending and straightening the elbows (turning it into a press)",
                             "Keep a soft, fixed bend in your elbows and move only at the shoulders", "medium",
                             f"elbow angle changes by ~{rng:.0f}° each rep"))


def family_checks(c: _Ctx, fam: str, raw_left: np.ndarray, raw_right: np.ndarray):
    t = c.track
    if fam in ("squat", "leg_press"):
        _check_valgus(c)
        if fam == "squat":
            _check_forward_lean(c, 50, "Excessive forward lean", "Keep your chest up and brace your core as you sit down")
        else:
            ang, _, _ = joint_angles(t, "knee")
            tops = [ang[i] for i in c.frames("rest_t") if not np.isnan(ang[i])]
            if tops and np.median(tops) > 176:
                c.add(8, _issue("knee_lockout", "Snapping the knees into lockout", "Stop just short of locking your knees at the top", "low"))
    elif fam == "lunge":
        _check_forward_lean(c, 30, "Leaning forward in the lunge", "Keep your torso upright and lower straight down")
        if c.view != "side":
            _check_valgus(c)
    elif fam == "hinge":
        c.assessed.append("hip lockout")
        c.skip("spine rounding", "cannot be measured reliably from 2D video – trainer to check")
        if c.view != "front":
            # Hips rising before the chest: knees extend much faster than hips early in the lift
            ka, _, _ = joint_angles(t, "knee")
            ha, _, _ = joint_angles(t, "hip")
            early = []
            for r in c.reps:
                a, b = r.concentric(c.prof)
                i0, i1 = _at(t.times, a), _at(t.times, a + (b - a) / 3)
                dk, dh = ka[i1] - ka[i0], ha[i1] - ha[i0]
                if not np.isnan(dk) and not np.isnan(dh) and dk > 15 and dk > 2.5 * max(dh, 1):
                    early.append(r)
            c.assessed.append("hip/chest timing")
            if early:
                r = early[0]
                c.add(15, _issue("hips_rise_first", "Hips rising before the chest", "Drive through the floor and lift your chest and hips together",
                                 "medium", f"in {len(early)} rep(s)", t_start=r.start, t_end=r.end))
    elif fam == "bench_press":
        c.skip("elbow flare and bar path", "needs an overhead or head-on view")
        _check_symmetry(c, raw_left, raw_right, "arm extension")
    elif fam == "overhead_press":
        _check_lean_back(c, 15)
        _check_symmetry(c, raw_left, raw_right, "pressing")
    elif fam == "push_up":
        _check_body_line(c, c.frames("peak") + c.frames("rest_t"))
        c.skip("elbow flare", "needs a front or overhead view")
    elif fam == "pull_up":
        nose, lw, rw = _pts(t, NOSE, True), _pts(t, L_WRIST, True), _pts(t, R_WRIST, True)
        cleared, judged = 0, 0
        for i in c.frames("peak"):
            with np.errstate(all="ignore"):
                hand_y = np.nanmean([lw[i, 1], rw[i, 1]])
            if not np.isnan(nose[i, 1]) and not np.isnan(hand_y):
                judged += 1
                cleared += nose[i, 1] <= hand_y
        if judged:
            c.assessed.append("chin over the bar")
            c.metrics["chin_over_bar_reps"] = int(cleared)
            if cleared < judged / 2:
                c.add(15, _issue("chin_below_bar", "Chin not clearing the bar", "Pull until your chin is above the bar on every rep",
                                 "medium", f"chin cleared the bar in {cleared}/{judged} reps"))
        else:
            c.skip("chin over the bar", "head or hands not visible")
        hips = _mid(t, L_HIP, R_HIP)
        tl = torso_length(t)
        if not np.isnan(tl) and tl > 0:
            sway = _rng(hips[:, 0]) / tl
            c.metrics["swing_index"] = round(sway, 2)
            c.assessed.append("body swing")
            if sway > 0.35:
                c.add(15, _issue("kipping", "Swinging / kipping", "Start each rep from a still hang and keep your legs quiet",
                                 "medium", "hips swing noticeably during the set"))
    elif fam == "lat_pulldown":
        _check_swing(c, 20, "Leaning back and using momentum", "Lean back only slightly and keep your torso still as you pull")
    elif fam == "row":
        _check_swing(c, 20, "Using body momentum", "Keep your torso angle fixed and pull with your back")
    elif fam == "curl":
        _check_swing(c, 12, "Body swinging", "Keep your torso still; lower the weight if you need to swing it up")
        _check_elbow_drift(c, 25, "Elbows moving {direction}", "Keep your elbows close to your torso")
        _check_symmetry(c, raw_left, raw_right, "curling")
    elif fam == "tricep_pushdown":
        _check_swing(c, 15, "Leaning in and using body weight", "Stand tall and keep your torso still – only the forearms move")
        _check_elbow_drift(c, 25, "Elbows moving {direction}", "Pin your elbows to your sides")
    elif fam == "lateral_raise":
        _check_swing(c, 12, "Body swinging", "Keep your torso still; use a lighter weight if you need momentum")
        pk = [r.peak_angle for r in c.reps]
        if pk and np.median(pk) > 110:
            c.add(10, _issue("too_high", "Raising the arms above shoulder height", "Stop at shoulder height to keep tension on the side delts", "low",
                             f"arms reach ~{np.median(pk):.0f}°"))
        _check_elbow_bend(c, 130, "Bending the elbows too much", "Keep only a slight bend in your elbows")
        _check_symmetry(c, raw_left, raw_right, "arm height")
    elif fam == "chest_fly":
        if c.view == "side":
            c.skip("arm path", "a front or head-on view is best for flys")
        _check_elbow_bend(c, 100, "Arms too bent", "Keep a soft, fixed bend in your elbows", vary_limit=35)


# ---------------------------------------------------------------- shared scoring

def _quality_flags(track: PoseTrack) -> list[str]:
    flags = []
    if track.detection_rate < 0.6:
        flags.append("body_obstructed")
    if track.detection_rate < 0.3:
        flags.append("no_person_detected")
    if (float(track.times[-1]) if len(track.times) else 0.0) < 2:
        flags.append("too_short")
    return flags


def _stability(track: PoseTrack, family: str | None, metrics: dict, issues: list[dict], view: str) -> float | None:
    """Wobble of the hip centre around its smooth path, foot movement and lateral drift, normalised by torso length."""
    hips = _mid(track, L_HIP, R_HIP)
    feet = _mid(track, L_ANKLE, R_ANKLE)
    torso = torso_length(track)
    if np.isnan(torso) or torso <= 0 or np.sum(~np.isnan(hips[:, 0])) <= 10:
        return None
    hx = hips[:, 0]
    with np.errstate(all="ignore"):
        wobble = float(np.nanstd(hx - smooth(hx, 9)) / torso)
        foot_move = float(np.nanstd(feet[:, 0]) / torso) if np.sum(~np.isnan(feet[:, 0])) > 10 else 0.0
        drift = float(np.nanstd(hx) / torso) if view == "front" else 0.0
    metrics.update(hip_wobble=round(wobble, 3), foot_movement=round(foot_move, 3), lateral_drift=round(drift, 3))
    allowed_feet = {"lunge": 0.3, "running": 1.0, "pull_up": 0.5}.get(family or "", 0.06)
    penalty = wobble * 900 + max(0.0, foot_move - allowed_feet) * 300 + max(0.0, drift - 0.08) * 300
    if foot_move > allowed_feet * 2:
        issues.append(_issue("feet_shifting", "Feet shifting during the set", "Set your feet before you start and keep them planted", "low"))
    return float(np.clip(100 - penalty, 0, 100))


def _overall(scores: dict[str, float]) -> float | None:
    weights = {"posture": 0.4, "range_of_motion": 0.25, "stability": 0.15, "movement_control": 0.2}
    valid = {k: v for k, v in scores.items() if v is not None and not np.isnan(v)}
    if not valid:
        return None
    return round(sum(valid[k] * weights[k] for k in valid) / sum(weights[k] for k in valid), 1)


def _strengths(scores: dict, metrics: dict, reps: list[Rep]) -> list[str]:
    out = []
    if scores.get("stability", 0) >= 85:
        out.append("Stable base with little side-to-side sway")
    if scores.get("movement_control", 0) >= 80:
        out.append("Consistent, controlled tempo")
    if scores.get("range_of_motion", 0) >= 85:
        out.append("Full range of motion")
    if scores.get("posture", 0) >= 90 and metrics.get("_posture_checks", 0) > 0:
        out.append("Good body position throughout")
    if len(reps) >= 3 and metrics.get("peak_std_deg", 99) <= 6:
        out.append("Very consistent range of motion across reps")
    return out


# ---------------------------------------------------------------- entry points

def analyse(track: PoseTrack, family: str | None) -> Analysis:
    if family in ISOMETRIC:
        return _analyse_plank(track)
    if family in CYCLIC:
        return _analyse_running(track)
    return _analyse_reps(track, family)


def _analyse_reps(track: PoseTrack, family: str | None) -> Analysis:
    flags = _quality_flags(track)
    view = camera_view(track)
    prof = PROFILES.get(family or "")
    if prof is None:
        # Unknown movement: follow the joint that moves most, with no exercise-specific checks
        best, best_amp = "knee", -1.0
        for j in ("knee", "hip", "elbow", "shoulder"):
            a, _, _ = joint_angles(track, j)
            if np.sum(~np.isnan(a)) > 5:
                amp = np.nanpercentile(a, 95) - np.nanpercentile(a, 5)
                if amp > best_amp:
                    best, best_amp = j, amp
        prof = Profile("generic", best, True, 90, 130, 155, "Short range of motion", "Move through your full range of motion",
                       "Not returning to the start position", "Return fully to the start position each rep")
        flags.append("generic_analysis")

    raw, left, right = joint_angles(track, prof.signal)
    visible_frac = float(np.mean(~np.isnan(raw))) if len(raw) else 0.0
    if visible_frac < 0.6:
        flags.append("poor_camera_angle")
    k = max(3, int(round(track.fps / 5)) | 1)
    sig = smooth(raw, k)
    res = count_reps(sig, track.times, prof)
    reps = res.reps
    if res.amplitude < prof.min_amp:
        flags.append("little_movement_detected")

    metrics: dict = {
        "signal": prof.signal, "amplitude_deg": round(res.amplitude, 1), "camera_view": view,
        "visible_fraction": round(visible_frac, 2), "start_position": res.start_position,
        "reps_detected": len(reps), "rep_timeline": [r.to_json() for r in reps],
    }
    if res.partials:
        metrics["partial_reps"] = res.partials
    if res.unfinished:
        metrics["unfinished_rep"] = res.unfinished
        flags.append("video_ends_mid_rep")

    c = _Ctx(track, prof, reps, view)
    scores: dict[str, float] = {}
    if reps:
        peaks = np.array([r.peak_angle for r in reps])
        rests = np.array([r.rest_angle for r in reps])
        durations = np.array([r.end - r.start for r in reps])
        metrics.update(
            peak_angles=[round(float(p), 1) for p in peaks], mean_peak_deg=round(float(peaks.mean()), 1),
            peak_std_deg=round(float(peaks.std()), 1), mean_rep_seconds=round(float(durations.mean()), 2),
        )

        # Range of motion: turnaround vs target, return to start, consistency between reps
        rom = _score(float(np.median(peaks)), prof.peak_good, prof.peak_poor) - max(0.0, float(peaks.std()) - 5) * 2
        rest_poor = prof.rest_good - 30 if prof.rest_high else prof.rest_good + 30
        ret = _score(float(np.median(rests)), prof.rest_good, rest_poor)
        scores["range_of_motion"] = float(np.clip(0.75 * rom + 0.25 * ret, 0, 100))
        c.assessed.append("range of motion")
        short_peak = [r for r in reps if not r.full_peak]
        short_rest = [r for r in reps if not r.full_rest]
        if short_peak:
            r = short_peak[0]
            c.issues.append(_issue("short_peak", prof.peak_miss, prof.peak_cue, "medium" if len(short_peak) > len(reps) / 2 else "low",
                                   f"{len(short_peak)} of {len(reps)} reps (e.g. {r.peak_angle:.0f}° vs target {prof.peak_good:.0f}°)",
                                   t_start=r.start, t_end=r.end, at=r.peak))
        if short_rest:
            r = short_rest[0]
            c.issues.append(_issue("short_rest", prof.rest_miss, prof.rest_cue, "medium" if len(short_rest) > len(reps) / 2 else "low",
                                   f"{len(short_rest)} of {len(reps)} reps (e.g. {r.rest_angle:.0f}° vs target {prof.rest_good:.0f}°)",
                                   t_start=r.start, t_end=r.end))
        if peaks.std() > 10:
            c.issues.append(_issue("inconsistent_rom", "Inconsistent range between reps", "Aim for the same depth on every rep", "low",
                                   f"varies by ±{peaks.std():.0f}°"))
        if res.partials:
            c.issues.append(_issue("partial_reps", f"{len(res.partials)} incomplete repetition(s)", prof.peak_cue, "low",
                                   "started a rep but did not reach the turnaround", t_start=res.partials[0]["t_start"]))

        # Movement control: tempo consistency, smoothness and the lowering phase
        tempo_cv = float(durations.std() / (durations.mean() + 1e-9)) if len(durations) > 1 else 0.0
        dt = float(np.diff(track.times).mean()) if len(track.times) > 1 else 1 / 15
        jerk = float(np.nanmean(np.abs(np.diff(sig, n=2)))) / (dt ** 2 + 1e-9) / 1000
        ecc = np.array([np.subtract(*r.eccentric(prof)[::-1]) for r in reps])
        metrics.update(tempo_cv=round(tempo_cv, 2), jerk_index=round(jerk, 2), mean_lowering_seconds=round(float(ecc.mean()), 2))
        control = 100 - tempo_cv * 120 - max(0.0, jerk - 2) * 8
        c.assessed.append("tempo and control")
        if np.median(ecc) < 0.5:
            control -= 15
            c.issues.append(_issue("fast_eccentric", "Lowering phase too fast", "Control the lowering phase – take about 2 seconds",
                                   "medium", f"lowering takes ~{np.median(ecc):.1f}s"))
        elif (durations < 1.0).sum() > len(reps) / 2:
            r = reps[int(np.argmin(durations))]
            c.issues.append(_issue("rushed_tempo", "Rushed reps", "Slow down and control every rep", "low",
                                   f"{int((durations < 1.0).sum())} rep(s) under 1 s", t_start=r.start, t_end=r.end))
        scores["movement_control"] = float(np.clip(control, 0, 100))

        family_checks(c, prof.family, left, right)
    else:
        flags.append("no_reps_detected")

    stab = _stability(track, family, metrics, c.issues, view)
    if stab is not None:
        scores["stability"] = stab
    if reps:
        scores["posture"] = float(np.clip(c.posture, 0, 100))
    metrics.update(c.metrics)
    metrics["_posture_checks"] = sum(1 for a in c.assessed if a not in ("range of motion", "tempo and control"))

    conf = rep_confidence(track, raw, sig, res, prof)
    reliable = bool(reps) and conf >= REP_RELIABLE and not ({"no_person_detected", "body_obstructed"} & set(flags))
    if reps and not reliable:
        flags.append("low_rep_confidence")
    incomplete = (sum(1 for r in reps if not r.complete) + len(res.partials)) if reliable else None

    overall = _overall(scores) if reps else None
    return Analysis(
        family=family, view=view, reps=reps, rep_count=len(reps) if reliable else None, rep_confidence=round(conf, 3),
        incomplete_reps=incomplete, scores={k: round(v, 1) for k, v in scores.items() if not np.isnan(v)}, overall=overall,
        strengths=_strengths(scores, metrics, reps) if reps else [], issues=c.issues, flags=sorted(set(flags)), metrics=metrics,
        assessed=c.assessed, not_assessed=c.not_assessed,
    )


def _analyse_plank(track: PoseTrack) -> Analysis:
    """Isometric hold: time in position, body line and steadiness. Repetitions do not apply."""
    flags = _quality_flags(track)
    view = camera_view(track)
    c = _Ctx(track, None, [], view)
    lean = np.abs(torso_lean(track))
    horizontal = lean > 55  # torso closer to horizontal than vertical
    hold_mask = horizontal & ~np.isnan(lean)
    dt = float(np.diff(track.times).mean()) if len(track.times) > 1 else 1 / 15
    hold = float(hold_mask.sum() * dt)
    metrics: dict = {"camera_view": view, "hold_seconds": round(hold, 1)}
    scores: dict[str, float] = {}
    if hold < 2:
        flags.append("no_hold_detected")
    else:
        idx = list(np.where(hold_mask)[0])
        med = _check_body_line(c, idx)
        if med is not None:
            scores["posture"] = float(np.clip(c.posture, 0, 100))
            # Steadiness: how much the hips move up and down while holding
            s = near_side(track, (L_HIP, R_HIP))
            hy = _pts(track, (L_HIP, R_HIP)[s], True)[:, 1]
            tl = torso_length(track)
            if tl > 0 and not np.isnan(tl):
                with np.errstate(all="ignore"):
                    shake = float(np.nanstd(hy[hold_mask]) / tl)
                metrics["hip_movement"] = round(shake, 3)
                scores["stability"] = float(np.clip(100 - max(0.0, shake - 0.02) * 1200, 0, 100))
                c.assessed.append("steadiness")
                if shake > 0.06:
                    c.issues.append(_issue("hips_moving", "Hips moving during the hold", "Hold still – brace as if someone is about to poke your stomach", "low"))
            # Line drift over the hold (fatigue): last third vs first third
            _, l, r = joint_angles(track, "body_line")
            line = (l, r)[s]
            n = len(idx)
            if n >= 9:
                first, last = np.nanmedian(line[idx[: n // 3]]), np.nanmedian(line[idx[-n // 3 :]])
                if not np.isnan(first) and not np.isnan(last) and first - last > 10:
                    c.issues.append(_issue("fatigue_sag", "Form breaks down towards the end", "End the hold when you can no longer keep a straight line", "low",
                                           f"body line drops ~{first - last:.0f}° over the hold"))
    c.skip("repetitions", "not applicable to a plank hold")
    stab = scores.get("stability")
    overall = _overall(scores) if "posture" in scores else None
    strengths = []
    if scores.get("posture", 0) >= 90:
        strengths.append("Straight body line from shoulders to ankles")
    if stab is not None and stab >= 85:
        strengths.append("Very steady hold")
    if hold >= 30:
        strengths.append(f"Solid {hold:.0f}-second hold")
    return Analysis(family="plank", view=view, reps=[], rep_count=None, rep_confidence=0.0, incomplete_reps=None,
                    scores={k: round(v, 1) for k, v in scores.items()}, overall=overall, strengths=strengths, issues=c.issues,
                    flags=sorted(set(flags)), metrics={**metrics, **c.metrics}, assessed=c.assessed, not_assessed=c.not_assessed,
                    reps_applicable=False)


def _analyse_running(track: PoseTrack) -> Analysis:
    """Treadmill running: cadence, trunk lean, vertical bounce. Repetitions do not apply."""
    flags = _quality_flags(track)
    view = camera_view(track)
    c = _Ctx(track, None, [], view)
    metrics: dict = {"camera_view": view}
    scores: dict[str, float] = {}
    la, ra = _pts(track, L_ANKLE, True), _pts(track, R_ANKLE, True)
    diff = smooth(la[:, 1] - ra[:, 1], 3)
    good = ~np.isnan(la[:, 1]) & ~np.isnan(ra[:, 1])
    duration = float(track.times[-1] - track.times[0]) if len(track.times) > 1 else 0.0
    if good.mean() > 0.6 and duration >= 4:
        centred = diff - np.nanmedian(diff)
        amp = _rng(centred)
        band = 0.15 * amp
        state, steps = 0, 0
        for v in centred:  # each sign change with hysteresis = one foot strike
            s = 1 if v > band else -1 if v < -band else 0
            if s and s != state:
                steps += state != 0
                state = s
        cadence = steps / duration * 60
        metrics.update(cadence_spm=round(cadence), steps_counted=steps)
        c.assessed.append("cadence")
        if 60 < cadence < 150:
            c.add(10, _issue("low_cadence", "Low step rate (likely overstriding)", "Take shorter, quicker steps – aim for about 160–180 steps per minute",
                             "low", f"~{cadence:.0f} steps/min"))
        elif cadence <= 60:
            flags.append("cadence_unclear")
    else:
        c.skip("cadence", "feet not visible for long enough")
    if view != "front":
        lean = torso_lean(track)
        v = float(np.nanmedian(lean)) if np.sum(~np.isnan(lean)) > 10 else float("nan")
        if not np.isnan(v):
            metrics["trunk_lean_deg"] = round(v, 1)
            c.assessed.append("trunk lean")
            if v < -3:
                c.add(15, _issue("leaning_back", "Leaning back while running", "Run tall with a slight forward lean from the ankles", "medium", f"~{-v:.0f}° back"))
            elif v > 20:
                c.add(12, _issue("leaning_forward", "Bending forward at the waist", "Run tall – lean slightly from the ankles, not the hips", "low", f"~{v:.0f}° forward"))
    else:
        c.skip("trunk lean", "needs a side view")
    c.skip("foot strike and overstriding", "not measured reliably from video landmarks")
    hips = _mid(track, L_HIP, R_HIP)
    tl = torso_length(track)
    if tl > 0 and not np.isnan(tl) and np.sum(~np.isnan(hips[:, 1])) > 10:
        bounce = _rng(hips[:, 1]) / tl
        metrics["vertical_bounce"] = round(bounce, 2)
        scores["stability"] = float(np.clip(100 - max(0.0, bounce - 0.15) * 300, 0, 100))
        c.assessed.append("vertical bounce")
        if bounce > 0.35:
            c.issues.append(_issue("bouncing", "Too much vertical bounce", "Push forward rather than up; keep your head level", "low"))
    if c.assessed:
        scores["posture"] = float(np.clip(c.posture, 0, 100))
    c.skip("repetitions", "not applicable to running")
    return Analysis(family="running", view=view, reps=[], rep_count=None, rep_confidence=0.0, incomplete_reps=None,
                    scores={k: round(v, 1) for k, v in scores.items()}, overall=_overall(scores) if scores else None,
                    strengths=(["Upright running posture"] if scores.get("posture", 0) >= 90 else []), issues=c.issues,
                    flags=sorted(set(flags)), metrics={**metrics, **c.metrics}, assessed=c.assessed, not_assessed=c.not_assessed,
                    reps_applicable=False)
