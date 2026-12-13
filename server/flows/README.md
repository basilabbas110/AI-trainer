# WhatsApp Flows — Trainer CRM

`crm.flow.json` is a native WhatsApp Flow (Flow JSON 7.3, data API 3.0) backed by the
endpoint `POST /flows/endpoint` (`src/flows/endpoint.ts`). Flows run only on Meta's
WhatsApp Cloud API; with Whapi the bot keeps using interactive lists and buttons.

## Screens

| Screen | Components | Purpose |
|---|---|---|
| HOME | NavigationList | Clients, today / next 7 days, pending payments, revenue, workouts to review, diet plans, record payment, book session |
| CLIENTS | Dropdown (searchable, ≤200) | Pick a client |
| CLIENT | RichText (tables) | Profile: details, sessions, payments, upcoming |
| CLIENT_MENU | NavigationList | Payment history, bookings, workouts, progress, diet, videos, record payment, book session |
| PICK | RadioButtonsGroup | Choose a session / pending payment / plan / video / diet plan |
| DETAIL | RichText + RadioButtonsGroup | Records as tables, with next actions (mark paid, remind, approve & send, close) |
| PAY_FORM | Dropdown, TextInput, RadioButtonsGroup, DatePicker | Record a payment |
| BOOK_FORM | Dropdown, DatePicker → live free slots, RadioButtonsGroup | Book a session (one-off or weekly) |
| ATTEND | RadioButtonsGroup | Attended / no-show |
| DONE | RichText | Result (terminal) |

## Requirements (Meta)

1. A phone number on the **WhatsApp Cloud API** (a number connected to Whapi or the WhatsApp app can't be used at the same time).
2. A verified Meta Business account, a Meta app connected to the WABA, and a **system user token** with `whatsapp_business_management` and `whatsapp_business_messaging`.
3. This server on a **public HTTPS URL** (`PUBLIC_SERVER_URL`); Meta calls `/flows/endpoint`.

## Setup

```
# .env: WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_BUSINESS_ACCOUNT_ID, WHATSAPP_APP_SECRET, PUBLIC_SERVER_URL
# and remove WHAPI_TOKEN so the server uses the Cloud API.
cd server
npx tsx --env-file=../.env scripts/flows-setup.ts            # key pair, public key upload, Flow created as DRAFT
# add WHATSAPP_CRM_FLOW_ID (printed) and WHATSAPP_FLOW_MODE=draft to .env, restart, test with "menu"
npx tsx --env-file=../.env scripts/flows-setup.ts --publish  # publish; then WHATSAPP_FLOW_MODE=published
```

The private key is written to `server/.secrets/flow_private.pem` (git-ignored). In production
set `WHATSAPP_FLOW_PRIVATE_KEY` (PEM or base64 of the PEM) instead of shipping the file.

## Security

- The `flow_token` in each Flow message is HMAC-signed (`INTERNAL_SECRET`) and names the trainer;
  it expires after 24 hours. The endpoint ignores any trainer id it didn't sign.
- Every read and write is filtered by that trainer's id; writes reuse the AI tools' handlers.
- Requests are verified with `X-Hub-Signature-256` (`WHATSAPP_APP_SECRET`) and decrypted with
  our RSA key; undecryptable requests get HTTP 421 so WhatsApp refreshes the public key.
