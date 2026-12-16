"""Supported exercises and how each maps onto a biomechanics family (see metrics.PROFILES)."""
from __future__ import annotations

# Exercises the recogniser is asked to choose from first. Names match the global catalogue.
SUPPORTED: dict[str, str] = {
    "Bicep Curl": "curl",
    "Hammer Curl": "curl",
    "Shoulder Press": "overhead_press",
    "Lateral Raise": "lateral_raise",
    "Bench Press": "bench_press",
    "Push-up": "push_up",
    "Pull-up": "pull_up",
    "Squat": "squat",
    "Lunge": "lunge",
    "Deadlift": "hinge",
    "Plank": "plank",
    "Lat Pulldown": "lat_pulldown",
    "Chest Fly": "chest_fly",
    "Tricep Pushdown": "tricep_pushdown",
    "Leg Press": "leg_press",
    "Treadmill Running": "running",
}

# Free-text names → family, most specific first. Covers common variations so that
# additional exercises (front squat, RDL, dips, rows, front raises ...) are analysed too.
_KEYWORDS: list[tuple[str, str | None]] = [
    ("leg curl", None), ("leg extension", None), ("calf raise", None), ("crunch", None), ("sit-up", None), ("sit up", None),
    ("hammer curl", "curl"), ("curl", "curl"),
    ("pushdown", "tricep_pushdown"), ("push down", "tricep_pushdown"), ("push-down", "tricep_pushdown"),
    ("tricep extension", "tricep_pushdown"), ("triceps extension", "tricep_pushdown"),
    ("lateral raise", "lateral_raise"), ("side raise", "lateral_raise"), ("front raise", "lateral_raise"), ("y raise", "lateral_raise"),
    ("fly", "chest_fly"), ("flye", "chest_fly"), ("pec deck", "chest_fly"),
    ("pulldown", "lat_pulldown"), ("pull down", "lat_pulldown"), ("pull-down", "lat_pulldown"),
    ("pull-up", "pull_up"), ("pull up", "pull_up"), ("pullup", "pull_up"), ("chin", "pull_up"),
    ("push-up", "push_up"), ("push up", "push_up"), ("pushup", "push_up"), ("press up", "push_up"), ("press-up", "push_up"),
    ("plank", "plank"),
    ("treadmill", "running"), ("running", "running"), ("jogging", "running"), ("sprint", "running"),
    ("leg press", "leg_press"), ("hack squat", "leg_press"),
    ("lunge", "lunge"), ("split squat", "lunge"), ("step up", "lunge"), ("step-up", "lunge"),
    ("squat", "squat"),
    ("deadlift", "hinge"), ("rdl", "hinge"), ("hip thrust", "hinge"), ("good morning", "hinge"), ("glute bridge", "hinge"), ("kettlebell swing", "hinge"),
    ("shoulder press", "overhead_press"), ("overhead press", "overhead_press"), ("military", "overhead_press"),
    ("ohp", "overhead_press"), ("arnold", "overhead_press"), ("push press", "overhead_press"),
    ("bench", "bench_press"), ("chest press", "bench_press"), ("dip", "bench_press"), ("floor press", "bench_press"),
    ("row", "row"),
]

_BY_CATEGORY = {
    "squats": "squat", "lunge": "lunge", "machine": "leg_press", "hinge": "hinge", "press": "bench_press",
    "pull": "row", "curl": "curl", "raise": "lateral_raise", "core": "plank", "fly": "chest_fly",
    "pushdown": "tricep_pushdown", "cardio": "running",
}


def family_for(exercise_name: str | None, category: str | None = None) -> str | None:
    n = (exercise_name or "").lower().strip()
    if n in (k.lower() for k in SUPPORTED):
        return next(v for k, v in SUPPORTED.items() if k.lower() == n)
    for key, fam in _KEYWORDS:
        if key in n:
            return fam
    return _BY_CATEGORY.get((category or "").lower())
