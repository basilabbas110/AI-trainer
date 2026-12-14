import crypto from 'node:crypto';
import { config } from './config.js';

/*
 * WhatsApp transport: Meta's official WhatsApp Cloud API (Graph API).
 * Sending: POST https://graph.facebook.com/<version>/<PHONE_NUMBER_ID>/messages
 * Receiving: the webhook in index.ts (GET verification + POST messages).
 */

/** WhatsApp wants digits only, no "+" */
const waNumber = (phone: string) => phone.replace(/[^\d]/g, '');
/** We store E.164 with "+" */
export const e164 = (waId: string) => (waId.startsWith('+') ? waId : `+${waId}`);

export class WhatsAppError extends Error {
  constructor(message: string, public code?: number) {
    super(message);
  }
  /** Meta 131047 = outside the 24h customer service window; a template is required. */
  get needsTemplate() {
    return this.code === 131047;
  }
}

// ----------------------------------------------------------------- HTTP helpers

async function call(url: string, init: RequestInit, token: string) {
  const res = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('WhatsApp API error', res.status, JSON.stringify(json).slice(0, 1000));
    const msg = json?.error?.message ?? json?.message ?? res.statusText;
    throw new WhatsAppError(`WhatsApp API ${res.status}: ${msg}`, json?.error?.code);
  }
  return json;
}

const meta = (path: string, body: unknown) =>
  call(`https://graph.facebook.com/${config.whatsapp.apiVersion}/${path}`, { method: 'POST', body: JSON.stringify(body) }, config.whatsapp.token);


// ----------------------------------------------------------------- Sending

/** Sends text, splitting messages longer than WhatsApp's 4096-character limit. Returns message ids. */
export async function sendText(to: string, body: string): Promise<string[]> {
  const chunks: string[] = [];
  let rest = body.trim();
  while (rest.length > 4000) {
    let cut = rest.lastIndexOf('\n', 4000);
    if (cut < 2000) cut = 4000;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  const ids: string[] = [];
  for (const chunk of chunks) {
    const r = await meta(`${config.whatsapp.phoneNumberId}/messages`, {
      messaging_product: 'whatsapp',
      to: waNumber(to),
      type: 'text',
      text: { body: chunk, preview_url: true },
    });
    ids.push(r.messages?.[0]?.id);
  }
  return ids;
}

/** Approved template message (needed outside the 24-hour customer service window). */
export async function sendTemplate(to: string, name: string, params: string[], language = config.whatsapp.templateLanguage) {
  return meta(`${config.whatsapp.phoneNumberId}/messages`, {
    messaging_product: 'whatsapp',
    to: waNumber(to),
    type: 'template',
    template: {
      name,
      language: { code: language },
      components: params.length
        ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text: text.slice(0, 1000) })) }]
        : [],
    },
  });
}

/**
 * Sends free text. Falls back to the configured reminder template when the
 * recipient has not messaged in the last 24 hours.
 */
export async function sendTextOrTemplate(to: string, body: string) {
  try {
    return await sendText(to, body);
  } catch (e) {
    if (e instanceof WhatsAppError && e.needsTemplate && config.whatsapp.reminderTemplate) {
      await sendTemplate(to, config.whatsapp.reminderTemplate, [body.replace(/\n+/g, ' · ')]);
      return [];
    }
    throw e;
  }
}

export async function sendDocument(to: string, link: string, filename: string, caption?: string) {
  return meta(`${config.whatsapp.phoneNumberId}/messages`, {
    messaging_product: 'whatsapp',
    to: waNumber(to),
    type: 'document',
    document: { link, filename, caption },
  });
}

// ----------------------------------------------------------------- Interactive messages
// Limits follow the official Cloud API: list ≤ 10 rows in
// total, row title ≤ 24 chars, description ≤ 72, ids ≤ 200; ≤ 3 reply buttons of ≤ 20 chars.

export type ListRow = { id: string; title: string; description?: string };
export type ListMessage = { header?: string; body: string; footer?: string; button: string; sections: { title?: string; rows: ListRow[] }[] };
export type ButtonMessage = { header?: string; body: string; footer?: string; buttons: { id: string; title: string }[] };

const cut = (s: string | undefined, n: number) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s);

export async function sendList(to: string, m: ListMessage): Promise<string[]> {
  const sections = m.sections.map((s) => ({
    ...(s.title ? { title: cut(s.title, 24) } : {}),
    rows: s.rows.map((r) => ({ id: r.id, title: cut(r.title, 24)!, ...(r.description ? { description: cut(r.description, 72) } : {}) })),
  }));
  const header = m.header ? { header: { type: 'text', text: cut(m.header, 60) } } : {};
  const footer = m.footer ? { footer: { text: cut(m.footer, 60) } } : {};
  const r = await meta(`${config.whatsapp.phoneNumberId}/messages`, {
    messaging_product: 'whatsapp', to: waNumber(to), type: 'interactive',
    interactive: { type: 'list', ...header, body: { text: cut(m.body, 1024) }, ...footer, action: { button: cut(m.button, 20), sections } },
  });
  return [r.messages?.[0]?.id];
}

export async function sendButtons(to: string, m: ButtonMessage): Promise<string[]> {
  const buttons = m.buttons.slice(0, 3);
  const header = m.header ? { header: { type: 'text', text: cut(m.header, 60) } } : {};
  const footer = m.footer ? { footer: { text: cut(m.footer, 60) } } : {};
  const r = await meta(`${config.whatsapp.phoneNumberId}/messages`, {
    messaging_product: 'whatsapp', to: waNumber(to), type: 'interactive',
    interactive: {
      type: 'button', ...header, body: { text: cut(m.body, 1024) }, ...footer,
      action: { buttons: buttons.map((b) => ({ type: 'reply', reply: { id: b.id, title: cut(b.title, 20) } })) },
    },
  });
  return [r.messages?.[0]?.id];
}

/**
 * WhatsApp Flow message.
 * action 'data_exchange' asks our endpoint for the first screen (INIT);
 * 'navigate' opens `screen` directly with `data` (e.g. a client profile deep link).
 */
export async function sendFlow(to: string, f: {
  flowId: string; token: string; cta: string; body: string; header?: string; footer?: string;
  mode?: 'draft' | 'published'; action?: 'data_exchange' | 'navigate'; screen?: string; data?: Record<string, unknown>;
}): Promise<string[]> {
  const action = f.action ?? 'data_exchange';
  const r = await meta(`${config.whatsapp.phoneNumberId}/messages`, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: waNumber(to), type: 'interactive',
    interactive: {
      type: 'flow',
      ...(f.header ? { header: { type: 'text', text: cut(f.header, 60) } } : {}),
      body: { text: cut(f.body, 1024) },
      ...(f.footer ? { footer: { text: cut(f.footer, 60) } } : {}),
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_token: f.token,
          flow_id: f.flowId,
          flow_cta: cut(f.cta, 30),
          mode: f.mode ?? 'published',
          flow_action: action,
          ...(action === 'navigate' ? { flow_action_payload: { screen: f.screen, ...(f.data ? { data: f.data } : {}) } } : {}),
        },
      },
    },
  });
  return [r.messages?.[0]?.id];
}

export async function markRead(messageId: string) {
  try {
    await meta(`${config.whatsapp.phoneNumberId}/messages`, { messaging_product: 'whatsapp', status: 'read', message_id: messageId });
  } catch {
    /* non-critical */
  }
}

export async function downloadMedia(mediaId: string): Promise<{ data: Buffer; mimeType: string }> {
  const api = `https://graph.facebook.com/${config.whatsapp.apiVersion}`;
  const metaRes = await fetch(`${api}/${mediaId}`, { headers: { Authorization: `Bearer ${config.whatsapp.token}` } });
  const info: any = await metaRes.json();
  if (!metaRes.ok) throw new Error(`Media lookup failed: ${info?.error?.message ?? metaRes.statusText}`);
  const fileRes = await fetch(info.url, { headers: { Authorization: `Bearer ${config.whatsapp.token}` } });
  if (!fileRes.ok) throw new Error(`Media download failed: ${fileRes.status}`);
  return { data: Buffer.from(await fileRes.arrayBuffer()), mimeType: info.mime_type ?? 'application/octet-stream' };
}

// ----------------------------------------------------------------- Receiving

const safeEqual = (a: string, b: string) =>
  a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** X-Hub-Signature-256: HMAC-SHA256 of the raw body with the app secret (APP_SECRET). */
export function verifyWebhook(rawBody: string, signatureHeader: string | undefined): boolean {
  if (!config.whatsapp.appSecret) return true; // verification disabled until APP_SECRET is set
  if (!signatureHeader?.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', config.whatsapp.appSecret).update(rawBody).digest('hex');
  return safeEqual(signatureHeader.slice(7), expected);
}

export type InboundMessage = {
  id: string;
  from: string; // E.164
  name?: string; // sender's WhatsApp display name, when Meta sends it
  timestamp: Date;
  type: 'text' | 'audio' | 'video' | 'image' | 'document' | 'interactive' | 'other';
  text?: string;
  /** id of the tapped list row / reply button (interactive replies only) */
  replyId?: string;
  mediaId?: string;
  mimeType?: string;
  caption?: string;
  filename?: string;
};

export function parseWebhook(payload: any): InboundMessage[] {
  return parseMeta(payload);
}

/** Flattens a Meta Cloud API webhook payload into inbound messages. Status updates are ignored. */
function parseMeta(payload: any): InboundMessage[] {
  const out: InboundMessage[] = [];
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      for (const m of change?.value?.messages ?? []) {
        const contact = (change?.value?.contacts ?? []).find((x: any) => x.wa_id === m.from);
        const base = { id: m.id, from: e164(m.from), name: contact?.profile?.name || undefined, timestamp: new Date(Number(m.timestamp) * 1000) };
        switch (m.type) {
          case 'text':
            out.push({ ...base, type: 'text', text: m.text?.body ?? '' });
            break;
          case 'audio':
            out.push({ ...base, type: 'audio', mediaId: m.audio.id, mimeType: m.audio.mime_type });
            break;
          case 'video':
            out.push({ ...base, type: 'video', mediaId: m.video.id, mimeType: m.video.mime_type, caption: m.video.caption });
            break;
          case 'image':
            out.push({ ...base, type: 'image', mediaId: m.image.id, mimeType: m.image.mime_type, caption: m.image.caption });
            break;
          case 'document':
            out.push({
              ...base,
              type: 'document',
              mediaId: m.document.id,
              mimeType: m.document.mime_type,
              caption: m.document.caption,
              filename: m.document.filename,
            });
            break;
          case 'interactive':
            if (m.interactive?.type === 'nfm_reply') {
              // A WhatsApp Flow was completed; everything was already saved by the Flow endpoint.
              out.push({ ...base, type: 'interactive', text: '', replyId: 'flow_completed' });
              break;
            }
            out.push({
              ...base,
              type: 'interactive',
              text: m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? '',
              replyId: m.interactive?.button_reply?.id ?? m.interactive?.list_reply?.id ?? undefined,
            });
            break;
          case 'button':
            out.push({ ...base, type: 'interactive', text: m.button?.text ?? '', replyId: m.button?.payload || undefined });
            break;
          default:
            out.push({ ...base, type: 'other' });
        }
      }
    }
  }
  return out;
}
