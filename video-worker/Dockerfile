FROM python:3.11-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libgl1 libglib2.0-0 curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# MediaPipe pose model (Tasks API)
RUN mkdir -p /models && curl -fsSL -o /models/pose_landmarker_full.task \
    https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/latest/pose_landmarker_full.task
ENV POSE_MODEL_PATH=/models/pose_landmarker_full.task
COPY . .
CMD ["python", "-u", "worker.py"]
