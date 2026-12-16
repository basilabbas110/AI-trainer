---
title: AI Trainer Video Worker
emoji: 🏋️
colorFrom: blue
colorTo: green
sdk: docker
app_port: 7860
pinned: false
---

# AI Trainer – video analysis worker

Analyses exercise videos queued by the WhatsApp server (Supabase `videos` table):
FFmpeg → MediaPipe pose → OpenAI recognition → rep counting and form checks →
report saved to Supabase → results sent on WhatsApp.

Deployed to a Hugging Face Space by `.github/workflows/deploy-video-worker.yml`.
Set these as **Space secrets**: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
`OPENAI_API_KEY`, `WHATSAPP_PROVIDER`, `WHATSAPP_TOKEN` + `PHONE_NUMBER_ID`
(Meta) or `WHAPI_TOKEN` (Whapi), `DASHBOARD_URL`.

`GET /` is a health check; `GET /wake` makes the worker check for videos now.
