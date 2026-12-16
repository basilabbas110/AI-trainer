"""Pose extraction with MediaPipe Pose Landmarker (Tasks API)."""
from __future__ import annotations

import base64
import contextlib
import os
import sys
from dataclasses import dataclass

import cv2
import numpy as np

# MediaPipe landmark indices
NOSE = 0
L_SHOULDER, R_SHOULDER = 11, 12
L_ELBOW, R_ELBOW = 13, 14
L_WRIST, R_WRIST = 15, 16
L_HIP, R_HIP = 23, 24
L_KNEE, R_KNEE = 25, 26
L_ANKLE, R_ANKLE = 27, 28
L_FOOT, R_FOOT = 31, 32


@dataclass
class PoseTrack:
    fps: float
    times: np.ndarray  # (N,) seconds
    landmarks: np.ndarray  # (N, 33, 4): x, y (normalised 0..1), z, visibility; NaN where no person
    width: int
    height: int

    @property
    def detection_rate(self) -> float:
        if len(self.times) == 0:
            return 0.0
        return float(np.mean(~np.isnan(self.landmarks[:, 0, 0])))

    def to_json(self) -> dict:
        lm = np.round(np.nan_to_num(self.landmarks, nan=-1.0), 4)
        return {"fps": self.fps, "times": np.round(self.times, 3).tolist(), "landmarks": lm.tolist()}


@contextlib.contextmanager
def _quiet_native_stderr():
    """MediaPipe's C++ layer prints dozens of harmless warnings while loading a model."""
    try:
        fd = sys.stderr.fileno()
    except (AttributeError, OSError, ValueError):
        yield
        return
    sys.stderr.flush()
    saved = os.dup(fd)
    devnull = os.open(os.devnull, os.O_WRONLY)
    try:
        os.dup2(devnull, fd)
        yield
    finally:
        os.dup2(saved, fd)
        os.close(devnull)
        os.close(saved)


def extract_pose(video_path: str, model_path: str | None = None) -> PoseTrack:
    import mediapipe as mp
    from mediapipe.tasks import python as mp_python
    from mediapipe.tasks.python import vision

    variant = os.environ.get("POSE_MODEL", "full").strip().lower()
    model_path = model_path or os.environ.get("POSE_MODEL_PATH") or f"/models/pose_landmarker_{'lite' if variant == 'lite' else 'full'}.task"
    options = vision.PoseLandmarkerOptions(
        base_options=mp_python.BaseOptions(model_asset_path=model_path),
        running_mode=vision.RunningMode.VIDEO,
        num_poses=1,
        min_pose_detection_confidence=0.5,
        min_pose_presence_confidence=0.5,
        min_tracking_confidence=0.5,
    )
    cap = cv2.VideoCapture(video_path)
    fps = cap.get(cv2.CAP_PROP_FPS) or 15.0
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    times, frames = [], []
    with _quiet_native_stderr():
        landmarker = vision.PoseLandmarker.create_from_options(options)
    with landmarker:
        i = 0
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            t_ms = int(i * 1000 / fps)
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            result = landmarker.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), t_ms)
            if result.pose_landmarks:
                lms = result.pose_landmarks[0]
                frames.append([[p.x, p.y, p.z, p.visibility if p.visibility is not None else 1.0] for p in lms])
            else:
                frames.append([[np.nan] * 4] * 33)
            times.append(t_ms / 1000)
            i += 1
    cap.release()
    return PoseTrack(fps=fps, times=np.array(times), landmarks=np.array(frames, dtype=float), width=width, height=height)


def keyframes_b64(video_path: str, count: int = 4, max_side: int = 512) -> list[str]:
    """Evenly spaced JPEG frames (base64) for multimodal exercise recognition."""
    cap = cv2.VideoCapture(video_path)
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 1
    out = []
    for k in range(count):
        cap.set(cv2.CAP_PROP_POS_FRAMES, int((k + 0.5) * total / count))
        ok, frame = cap.read()
        if not ok:
            continue
        h, w = frame.shape[:2]
        scale = max_side / max(h, w)
        if scale < 1:
            frame = cv2.resize(frame, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA)
        ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
        if ok:
            out.append(base64.b64encode(buf.tobytes()).decode())
    cap.release()
    return out


def thumbnail_jpeg(video_path: str, at_seconds: float = 0.5) -> bytes | None:
    cap = cv2.VideoCapture(video_path)
    cap.set(cv2.CAP_PROP_POS_MSEC, at_seconds * 1000)
    ok, frame = cap.read()
    cap.release()
    if not ok:
        return None
    ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 80])
    return buf.tobytes() if ok else None
