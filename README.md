# AI Personal Trainer – WhatsApp operating system for personal trainers

Trainers run their whole business from one WhatsApp chat. Clients, payments, bookings, videos, progress and plans are organised automatically in **Supabase**, with a web dashboard for the trainer and a read-only portal for clients.

```
WhatsApp (text · voice · video · images)
        │  Meta Cloud API webhook
        ▼
server/          Node + TypeScript
  • AI agent (OpenAI tool calling): intent → tools → Supabase
  • voice-note transcription, media filing
  • client booking assistant (clients message the same number)
  • reminders, renewals, attendance checks, weekly/monthly reports
  • Stripe payment links + webhook, Google Calendar sync
        │
        ▼
Supabase         Postgres + Auth + private Storage (RLS everywhere)
        ▲                                  ▲
        │ claim_next_video()               │ supabase-js (trainer / client JWT)
video-worker/    Python                  dashboard/   React + Vite
  FFmpeg → MediaPipe pose →              trainer dashboard + client portal
  exercise recognition → scores →
  feedback → WhatsApp the trainer
```

| Folder | What it is |
|---|---|
| `supabase/migrations` | Full schema: tables, enums, views, RLS policies, storage buckets, triggers and RPCs |
| `server` | WhatsApp webhook, AI agent with 32 trainer tools, client assistant (7 tools), scheduler, Stripe, Google Calendar, PDF reports |
| `video-worker` | Video analysis job runner (MediaPipe Pose Landmarker + heuristics + multimodal recognition) |
| `dashboard` | Trainer dashboard (overview, clients, client folders, calendar, payments, video review, settings) and client portal |

---

## 1. Supabase

1. Create a project at supabase.com.
2. Apply the schema, either with the CLI:
   ```bash
   npm i -g supabase
   supabase link --project-ref YOUR-REF
   supabase db push           # runs supabase/migrations/*.sql
   ```
   or paste the two migration files (in order) into **SQL Editor** and run them. Optionally run `supabase/seed.sql` for example FX rates.
3. **Auth → URL configuration**: set *Site URL* to your dashboard URL and add it to redirect URLs (client portal magic links).
4. Copy the project URL, `anon` key and `service_role` key into `.env`.

The migrations create five **private** storage buckets (`client-videos`, `voice-notes`, `client-images`, `reports`, `invoices`). Every file lives under `{trainer_id}/{client_id}/…`, which is what the storage policies check.

## 2. WhatsApp (Meta Cloud API)

The bot uses Meta's official WhatsApp Cloud API (Graph API) for everything: receiving messages through a webhook and sending replies, lists, buttons, documents and Flows.

1. On developers.facebook.com create an app (type *Business*) and add the **WhatsApp** product. *WhatsApp → API Setup* shows a free test number, its **Phone number ID** and the **WhatsApp Business Account ID**. A test number can only message the (max. 5) recipient numbers you verify there.
2. Token: the token on *API Setup* expires after 24 hours. For a lasting one: *Business Settings → Users → System users → Add* (Admin), assign the app and the WhatsApp account, then *Generate token* with `whatsapp_business_messaging` and `whatsapp_business_management` → `WHATSAPP_TOKEN`.
3. *App settings → Basic → App secret* → `APP_SECRET` (used to check the `X-Hub-Signature-256` header on every webhook call).
4. Choose any string as `VERIFY_TOKEN`. In *WhatsApp → Configuration → Webhook* set the **Callback URL** to `https://YOUR-SERVER/webhook`, the **Verify token** to the same string, then subscribe to the **messages** field.
5. Check the verification yourself: `https://YOUR-SERVER/webhook?hub.mode=subscribe&hub.verify_token=<VERIFY_TOKEN>&hub.challenge=12345` must show only `12345`.
6. **Messages outside the 24-hour window** (reminders) need an approved template. Create a *Utility* template with a single body variable, e.g. `{{1}}`, and set `WHATSAPP_REMINDER_TEMPLATE` to its name. Without it, reminders reach only people who messaged the bot in the last 24 hours.

| Variable | What it is |
|---|---|
| `WHATSAPP_TOKEN` | Graph API access token (system user token for production) |
| `PHONE_NUMBER_ID` | The bot number's Phone number ID |
| `VERIFY_TOKEN` | Any string; the same value goes in Meta's webhook settings |
| `APP_SECRET` | The Meta app's secret, for webhook signature checks |
| `WHATSAPP_API_VERSION` | Graph API version, default `v25.0` |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | Only for WhatsApp Flows (see `server/flows/README.md`) |

## 3. Configure and run

```bash
cp .env.example .env        # fill it in
docker compose up --build   # server :8080, dashboard :5173, video worker
```

Without Docker:

```bash
cd server && npm install && npm run dev
cd dashboard && cp .env.example .env && npm install && npm run dev
cd video-worker && pip install -r requirements.txt \
  && curl -o pose.task https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/latest/pose_landmarker_full.task \
  && POSE_MODEL_PATH=pose.task python worker.py
```

The server must be reachable over HTTPS for Meta (deploy it, or use a tunnel such as `cloudflared` / `ngrok` while developing).

## 4. First trainer

1. Open the dashboard → **Create account** (this creates the `trainers` row).
2. **Settings**: enter *your* WhatsApp number in international format (`+91…`), time zone, currency and session length; add working hours.
3. Send any message to the bot number from that phone, then press **Send test WhatsApp**.
4. Try:
   - "Add a new client called Adam, +919876543210. He's paid 1,500 AED for 10 sessions."
   - "Book Adam for Monday at 5 pm."
   - Send a squat video with the caption "Adam squat".
   - "Adam did 3×8 at 65 kg on squats today."
   - "Show me Adam's squat progress over the last three months."
   - "Create a 4-week strength plan for Adam, 3 days a week." → "Looks good, send it."
   - "How much did I make this month?" · "Who hasn't paid?" · "Send Adam a payment link for 10 more sessions."
   - A voice note: "Adam's knee felt better today, he hit 70 on squats for 5, weight 82.4 kilos."

Clients who message the same number (matched by phone) get the **client assistant**: see their sessions, book free slots, cancel with notice, check their balance and plan, or pass a message to the trainer. Clients whose e-mail is on file can sign in to the **client portal** with a magic link.

## 5. Optional integrations

**Stripe**: set `STRIPE_SECRET_KEY`; add a webhook endpoint `https://YOUR-SERVER/webhook/stripe` for `checkout.session.completed` and set `STRIPE_WEBHOOK_SECRET`. Payment links create a *pending* payment (and package) that becomes *paid/active* automatically. For Stripe Connect, put the trainer's connected account id in `trainers.stripe_account_id`.

**Google Calendar**: create an OAuth client (Web) with redirect URI `https://YOUR-SERVER/oauth/google/callback` and the Calendar API enabled; set `GOOGLE_CLIENT_ID/SECRET`. Trainers connect from **Settings**. The refresh token is stored in `trainer_secrets`, which only the server can read.

## How things work

**Client identification.** `find_client()` uses trigram similarity on names and nicknames. When a name is ambiguous ("Adam K" vs "Adam R") the agent asks instead of guessing.

**Sessions and packages.** When a booking becomes `completed`, a trigger deducts one session from the client's oldest active package (and refunds it if you undo). Double-booking is impossible: an exclusion constraint rejects overlapping live bookings.

**Reminders.** A database trigger creates a client reminder 24 h before each session (2 h for late bookings) and cancels it if the booking moves. The scheduler also asks the trainer about attendance 30 minutes after a session, flags packages on their last session, chases overdue payments weekly, sends a weekly digest every Monday 08:00 and builds monthly PDFs on the 1st. Every reminder has a `dedupe_key`, so nothing is sent twice. Run the scheduler on **one** server instance (`REMINDERS_ENABLED=false` on the others).

**Money.** Amounts are stored per currency and never summed across currencies, except in the consolidated figure, which uses `fx_rates` (keep these updated daily, e.g. with a cron job).

**Video analysis.**
1. The worker claims a job with `FOR UPDATE SKIP LOCKED`, so you can run several workers. Failed jobs retry up to 3 times.
2. FFmpeg normalises the video (≤1280 px, 15 fps, ≤90 s).
3. MediaPipe Pose Landmarker tracks 33 body landmarks.
4. The exercise comes from, in order of priority: the trainer's confirmation, the caption, or a multimodal model looking at keyframes.
5. Joint-angle signals drive repetition counting (hysteresis) and scores for range of motion, stability, movement control and posture: knee valgus (front view), forward lean (side view), hip lockout, asymmetry and tempo. Each issue carries a video timestamp.
6. The feedback text is generated only from the measured numbers. When the camera angle is poor, the body is obstructed, recognition confidence is low or no reps were found, the worker says so instead of inventing feedback.
7. Results are compared with the client's previous video of the same exercise.

**Scores are heuristics (`model_version = heuristic-v1`).** Validate them against your own assessments before presenting them to clients as reliable. Analyses only show in the client portal after the trainer reviews them and marks them visible, and trainer corrections (`trainer_overrides`) win everywhere. The spine is not assessed from 2D pose.

**Privacy.** Every table has RLS: trainers see only their own rows; portal clients get read-only access to their own approved data. The server and worker use the service-role key and always scope by `trainer_id`. **Delete client permanently** removes the client's storage files and all database rows (`purge_client`). Record consent on the client profile before processing videos.

## Project status / next steps

- Validate the technique scores on a labelled set of trainer-rated videos, and tune the thresholds in `video-worker/analysis/metrics.py`.
- Add WhatsApp templates for the client messages you need (plans, payment links, summaries) outside the 24-hour window.
- Invoices: the `invoices` table and bucket are ready; add your local invoice format/numbering.
- Multi-trainer studios: each trainer has an isolated account today. Add an `organisations` table if one owner needs to see several trainers' utilisation.
