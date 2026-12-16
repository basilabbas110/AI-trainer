"""FFmpeg/ffprobe helpers: validation, normalisation, audio transcription and image-quality stats."""
from __future__ import annotations

import json
import os
import re
import subprocess

import cv2
import numpy as np

MIN_SECONDS = float(os.environ.get("MIN_VIDEO_SECONDS", "1.5"))
# Longest video accepted at all, and the part of it that is analysed.
MAX_UPLOAD_SECONDS = float(os.environ.get("MAX_VIDEO_UPLOAD_SECONDS", "180"))
MAX_SECONDS = float(os.environ.get("MAX_VIDEO_SECONDS", "60"))
# Frames per second fed to pose tracking: the main cost of an analysis. 10 fps is plenty for rep timing.
ANALYSIS_FPS = float(os.environ.get("ANALYSIS_FPS", "10"))
# Upper bound on frames sent to pose tracking: long videos are sampled a little less densely
# (never below 6 fps, still several samples per rep), so analysis time stays roughly constant.
MAX_FRAMES = int(os.environ.get("ANALYSIS_MAX_FRAMES", "450"))
MAX_SIDE = int(os.environ.get("ANALYSIS_MAX_SIDE", "720"))
MAX_BYTES = int(float(os.environ.get("MAX_VIDEO_MB", "64")) * 1048576)
MIN_SIDE = 144

# ffprobe format names of the containers we accept (MP4/MOV share one demuxer).
SUPPORTED_FORMATS = {"mov", "mp4", "m4a", "3gp", "3g2", "mj2", "matroska", "webm", "avi", "mpeg", "mpegts"}


class VideoRejected(Exception):
    """A video that cannot be analysed, with a reason code and a message for the sender."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def probe(path: str) -> dict:
    """Validate file size, container, streams, resolution and duration. Raises VideoRejected."""
    size = os.path.getsize(path)
    if size == 0:
        raise VideoRejected("empty_file", "The video file arrived empty. Please send it again.")
    if size > MAX_BYTES:
        raise VideoRejected("too_large", f"The video is {size / 1048576:.0f} MB; the limit is {MAX_BYTES / 1048576:.0f} MB. "
                                         f"Please trim it to one set and send it again.")
    r = subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
                       capture_output=True, text=True, timeout=60)
    if r.returncode != 0:
        raise VideoRejected("unreadable", "I couldn't open that video – it may be corrupted or in an unsupported format. "
                                          "Please send it as a normal WhatsApp video (MP4).")
    info = json.loads(r.stdout or "{}")
    fmt = info.get("format") or {}
    names = set((fmt.get("format_name") or "").split(","))
    if not names & SUPPORTED_FORMATS:
        raise VideoRejected("unsupported_format", f"That video format ({fmt.get('format_name') or 'unknown'}) isn't supported. "
                                                  "Please send an MP4 or MOV video.")
    streams = info.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video" and s.get("disposition", {}).get("attached_pic") != 1), None)
    if video is None:
        raise VideoRejected("no_video_stream", "That file doesn't contain any video. Please send a video of your exercise.")
    has_audio = any(s.get("codec_type") == "audio" for s in streams)
    w, h = int(video.get("width") or 0), int(video.get("height") or 0)
    if min(w, h) < MIN_SIDE:
        raise VideoRejected("resolution_too_low", f"The video resolution ({w}×{h}) is too low to see your movement. "
                                                  "Please record in normal camera quality.")
    duration = float(fmt.get("duration") or video.get("duration") or 0)
    if duration <= 0:
        raise VideoRejected("unreadable", "I couldn't read the length of that video. Please send it again as an MP4.")
    if duration < MIN_SECONDS:
        raise VideoRejected("too_short", f"The video is only {duration:.1f} seconds long. Please film at least a few full repetitions.")
    if duration > MAX_UPLOAD_SECONDS:
        raise VideoRejected("too_long", f"The video is {duration:.0f} seconds long; the limit is {MAX_UPLOAD_SECONDS:.0f} seconds. "
                                        "Please send one set per video.")
    return {
        "duration": round(duration, 2), "width": w, "height": h, "codec": video.get("codec_name"),
        "format": fmt.get("format_name"), "size_bytes": size, "has_audio": has_audio,
        "truncated": duration > MAX_SECONDS,
    }


def analysis_fps(duration: float) -> float:
    window = max(1.0, min(duration, MAX_SECONDS))
    return round(max(6.0, min(ANALYSIS_FPS, MAX_FRAMES / window)), 2)


def normalise(src: str, dst: str, duration: float = MAX_SECONDS):
    """Long side ≤ MAX_SIDE, adaptive fps, no audio, first MAX_SECONDS seconds, rotation applied."""
    fps = analysis_fps(duration)
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-threads", "0", "-i", src, "-t", str(MAX_SECONDS),
         "-vf", f"fps={fps},scale='if(gt(iw,ih),min({MAX_SIDE},iw),-2)':'if(gt(iw,ih),-2,min({MAX_SIDE},ih))'",
         "-an", "-c:v", "libx264", "-preset", "ultrafast", "-tune", "fastdecode", "-crf", "24", "-pix_fmt", "yuv420p", dst],
        check=True, timeout=600,
    )


# ---------------------------------------------------------------- audio

def extract_audio(src: str, dst: str) -> float | None:
    """Mono 16 kHz MP3 of the analysed window. Returns the mean volume (dB), or None without usable audio."""
    r = subprocess.run(
        ["ffmpeg", "-y", "-i", src, "-t", str(MAX_SECONDS), "-vn", "-ac", "1", "-ar", "16000",
         "-af", "volumedetect", "-c:a", "libmp3lame", "-b:a", "48k", dst],
        capture_output=True, text=True, timeout=180,
    )
    if r.returncode != 0 or not os.path.exists(dst) or os.path.getsize(dst) < 2000:
        return None
    m = re.search(r"mean_volume:\s*(-?[\d.]+) dB", r.stderr)
    return float(m.group(1)) if m else None


_NUM_WORDS = {w: i for i, w in enumerate(
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen "
    "sixteen seventeen eighteen nineteen twenty".split())}


def spoken_count(transcript: str | None) -> int | None:
    """Highest number of an ascending count said out loud ("one, two, three ..."), if there is one."""
    if not transcript:
        return None
    tokens = re.findall(r"[a-z]+|\d+", transcript.lower())
    nums = [int(t) if t.isdigit() else _NUM_WORDS.get(t) for t in tokens]
    nums = [n for n in nums if n is not None and 0 < n <= 50]
    best = run = 0
    prev = None
    for n in nums:
        run = run + 1 if prev is not None and n == prev + 1 else (1 if n <= 2 else 0)
        prev = n
        if run >= 3:
            best = max(best, n)
    return best or None


# ---------------------------------------------------------------- image quality

def frame_stats(path: str, samples: int = 12) -> dict:
    """Brightness (mean luma 0-255) and sharpness (variance of the Laplacian) over sampled frames."""
    cap = cv2.VideoCapture(path)
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 1
    lum, sharp = [], []
    for k in range(samples):
        cap.set(cv2.CAP_PROP_POS_FRAMES, int((k + 0.5) * total / samples))
        ok, frame = cap.read()
        if not ok:
            continue
        g = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        lum.append(float(g.mean()))
        sharp.append(float(cv2.Laplacian(g, cv2.CV_64F).var()))
    cap.release()
    return {
        "brightness": round(float(np.median(lum)), 1) if lum else None,
        "sharpness": round(float(np.median(sharp)), 1) if sharp else None,
    }
