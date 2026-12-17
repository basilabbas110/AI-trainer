FROM python:3.11-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libgl1 libegl1 libgles2 libglib2.0-0 curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# MediaPipe pose models (Tasks API). POSE_MODEL=full (default, more accurate) or lite (~2x faster)
RUN mkdir -p /models && for v in full lite; do curl -fsSL -o /models/pose_landmarker_$v.task \
    https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_$v/float16/latest/pose_landmarker_$v.task; done
# PORT: health + /wake endpoint (Hugging Face Spaces expects 7860)
ENV PYTHONUNBUFFERED=1 PORT=7860
EXPOSE 7860
COPY . .
CMD ["python", "-u", "worker.py"]
