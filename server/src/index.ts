import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { config } from './config.js';
import { db } from './clients.js';
import { authUrl, exchangeCode, googleEnabled, verifyState } from './google.js';
import { enqueue } from './inbound.js';
import { startScheduler } from './scheduler.js';
import { createPaymentLink, handleStripeWebhook } from './stripe.js';
import { parseWebhook, sendText, verifyWebhook } from './whatsapp.js';
import { monthlyPdf } from './reports.js';
import { businessAnalytics, ensureInvoice } from './business.js';
import { startOnboarding } from './agent/onboarding.js';
import { handleFlowEndpoint } from './flows/endpoint.js';

const app = new Hono();
// The deployed dashboard, plus the local dev dashboard (it can call the hosted server too).
// Extra origins: CORS_ORIGINS=https://a.example,https://b.example
const corsOrigins = [config.dashboardUrl, 'http://localhost:5173', 'http://127.0.0.1:5173', ...(process.env.CORS_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean)];
app.use('/api/*', cors({ origin: corsOrigins, allowHeaders: ['Authorization', 'Content-Type'] }));

app.get('/', (c) => c.text('OK'));
app.get('/health', (c) => c.json({ ok: true }));

// ----- WhatsApp Cloud API webhook (Meta) ------------------------------------
// Registered at /webhook (set this as the Callback URL in Meta) and, for older
// configurations, /webhook/whatsapp.

// Verification: Meta calls GET with hub.mode, hub.verify_token and hub.challenge.
const verify = (c: any) => {
  const mode = c.req.query('hub.mode');
  const token = c.req.query('hub.verify_token');
  const challenge = c.req.query('hub.challenge');
  if (mode === 'subscribe' && token && token === config.whatsapp.verifyToken) return c.text(challenge ?? '', 200);
  return c.text('Forbidden', 403);
};

// Messages: answer 200 at once (Meta retries slow webhooks), then process in the background.
// Status-only payloads (sent / delivered / read receipts) produce no messages and are ignored.
const receive = async (c: any) => {
  const raw = await c.req.text();
  if (!verifyWebhook(raw, c.req.header('x-hub-signature-256'), c.req.query('secret'))) {
    console.warn(`webhook: rejected (${config.whatsapp.provider === 'whapi' ? 'wrong ?secret= for WHAPI_WEBHOOK_SECRET' : 'bad X-Hub-Signature-256, check APP_SECRET'})`);
    return c.text('Bad signature', 401);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return c.text('Bad JSON', 400);
  }
  for (const msg of parseWebhook(payload)) enqueue(msg);
  return c.text('OK', 200);
};

app.get('/webhook', verify);
app.post('/webhook', receive);
app.get('/webhook/whatsapp', verify);
app.post('/webhook/whatsapp', receive);

// ----- WhatsApp Flows data endpoint (Meta Cloud API) -------------------------
app.post('/flows/endpoint', async (c) => {
  const r = await handleFlowEndpoint(await c.req.text(), c.req.header('x-hub-signature-256'));
  return c.body(r.body, r.status as any, { 'Content-Type': 'text/plain' });
});

// ----- Stripe ----------------------------------------------------------------
app.post('/webhook/stripe', async (c) => {
  try {
    await handleStripeWebhook(await c.req.text(), c.req.header('stripe-signature'));
    return c.json({ received: true });
  } catch (e: any) {
    console.warn('stripe webhook', e.message);
    return c.text(e.message, 400);
  }
});

// ----- Dashboard API (Supabase JWT required) ------------------------------------
async function trainerFromRequest(authHeader?: string) {
  const token = authHeader?.replace(/^Bearer /, '');
  if (!token) return null;
  const { data } = await db.auth.getUser(token);
  if (!data.user) return null;
  const { data: trainer } = await db.from('trainers').select('*').eq('id', data.user.id).maybeSingle();
  return trainer;
}

app.post('/api/payment-link', async (c) => {
  const trainer = await trainerFromRequest(c.req.header('Authorization'));
  if (!trainer) return c.text('Unauthorized', 401);
  const body: any = await c.req.json();
  const { data: client } = await db.from('clients').select('*').eq('id', body.client_id).eq('trainer_id', trainer.id).maybeSingle();
  if (!client) return c.text('Client not found', 404);
  try {
    const link = await createPaymentLink({
      trainer, client, amount: Number(body.amount), currency: String(body.currency ?? trainer.default_currency).toUpperCase(),
      description: body.description ?? 'Personal training', sessions: body.sessions ? Number(body.sessions) : undefined,
    });
    return c.json(link);
  } catch (e: any) {
    return c.text(e.message, 400);
  }
});

app.post('/api/reports/monthly', async (c) => {
  const trainer = await trainerFromRequest(c.req.header('Authorization'));
  if (!trainer) return c.text('Unauthorized', 401);
  const { client_id, month }: any = await c.req.json();
  const { data: client } = await db.from('clients').select('*').eq('id', client_id).eq('trainer_id', trainer.id).maybeSingle();
  if (!client) return c.text('Client not found', 404);
  return c.json(await monthlyPdf(trainer, client, month));
});

app.get('/api/analytics', async (c) => {
  const trainer = await trainerFromRequest(c.req.header('Authorization'));
  if (!trainer) return c.text('Unauthorized', 401);
  const days = Math.min(Math.max(Number(c.req.query('days') ?? 30) || 30, 1), 365);
  return c.json(await businessAnalytics(trainer, days));
});

app.post('/api/invoices', async (c) => {
  const trainer = await trainerFromRequest(c.req.header('Authorization'));
  if (!trainer) return c.text('Unauthorized', 401);
  const { payment_id }: any = await c.req.json();
  try {
    return c.json(await ensureInvoice(trainer, String(payment_id)));
  } catch (e: any) {
    return c.text(e.message, 400);
  }
});

app.post('/api/onboarding', async (c) => {
  const trainer = await trainerFromRequest(c.req.header('Authorization'));
  if (!trainer) return c.text('Unauthorized', 401);
  const { client_id }: any = await c.req.json();
  const { data: client } = await db.from('clients').select('*').eq('id', client_id).eq('trainer_id', trainer.id).is('deleted_at', null).maybeSingle();
  if (!client) return c.text('Client not found', 404);
  try {
    return c.json(await startOnboarding(trainer, client));
  } catch (e: any) {
    return c.text(e.message, 400);
  }
});

app.post('/api/test-message', async (c) => {
  const trainer = await trainerFromRequest(c.req.header('Authorization'));
  if (!trainer?.whatsapp_number) return c.text('Set your WhatsApp number first', 400);
  try {
    await sendText(trainer.whatsapp_number, '👋 Your AI PT assistant is connected. Try: "Add a new client called Adam. He paid 1,500 AED for 10 sessions."');
    return c.json({ ok: true });
  } catch (e: any) {
    // Only add the "message first" hint when that is the actual cause (outside the 24-hour window).
    const hint = e?.code === 131047 || e?.code === 131026
      ? ' Message the bot number first so WhatsApp opens a 24-hour conversation window.'
      : e?.code === 131037
        ? ' Submit the display name for approval in WhatsApp Manager → Phone numbers.'
        : '';
    return c.text(`${e.message}.${hint}`, 400);
  }
});

app.get('/api/google/connect-url', async (c) => {
  const trainer = await trainerFromRequest(c.req.header('Authorization'));
  if (!trainer) return c.text('Unauthorized', 401);
  if (!googleEnabled()) return c.text('Google Calendar is not configured on the server', 400);
  return c.json({ url: authUrl(trainer.id) });
});

// ----- Google OAuth callback ----------------------------------------------------
app.get('/oauth/google/callback', async (c) => {
  const trainerId = verifyState(c.req.query('state') ?? '');
  const code = c.req.query('code');
  if (!trainerId || !code) return c.text('Invalid or expired link', 400);
  try {
    await exchangeCode(trainerId, code);
    return c.redirect(`${config.dashboardUrl}/settings?google=connected`);
  } catch (e: any) {
    return c.redirect(`${config.dashboardUrl}/settings?google=error&message=${encodeURIComponent(e.message)}`);
  }
});

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`AI PT server listening on :${info.port}`);
});
if (config.remindersEnabled) startScheduler();
