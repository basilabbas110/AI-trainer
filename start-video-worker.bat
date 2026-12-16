@echo off
REM Double-click to run the video analysis worker on this PC. Keep the window open.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0video-worker\scripts\start-worker.ps1"
