import { toFile } from 'openai';
import { config } from './config.js';
import { db, openai } from './clients.js';
import { clientTools } from './agent/clientTools.js';
import { needsOnboarding, onboardingPrompt, onboardingTools } from './agent/onboarding.js';
import { clientSystemPrompt, trainerSystemPrompt } from './agent/prompts.js';
import { rememberExchange, runAgent, type Ctx } from './agent/runtime.js';
import { handleTrainerMenu, menuNumber } from './clientMenu.js';
import { formActive, formIntent, handleForm, startForm } from './forms.js';
import { trainerTools } from './agent/trainerTools.js';
import { logOutbound, notifyTrainer, wakeVideoWorker } from './services.js';
import { downloadMedia, markRead, sendText, type InboundMessage } from './whatsapp.js';

const EXT: Record<string, string> = {
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/3gpp': '.3gp', 'video/webm': '.webm',
  'video/x-matroska': '.mkv', 'video/x-msvideo': '.avi', 'video/x-m4v': '.m4v', 'video/mpeg': '.mpeg',
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp',
  'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/amr': '.amr',
};

/** Video containers FFmpeg decodes reliably. Anything else is refused with a clear message. */
const VIDEO_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/3gpp', 'video/webm', 'video/x-matroska', 'video/x-msvideo', 'video/x-m4v', 'video/mpeg']);
const VIDEO_FILE_EXT = /\.(mp4|mov|3gp|webm|mkv|avi|m4v|mpe?g)$/i;

/** Thrown for media we deliberately refuse; the message is shown to the sender as is. */
class MediaRejected extends Error {}

/** Messages from one sender are processed strictly in order. */
const queues = new Map<string, Promise<void>>();
export function enqueue(msg: InboundMessage) {
  const prev = queues.get(msg.from) ?? Promise.resolve();
  const next = prev
    .then(() => handleInbound(msg))
    .catch((e) => console.error('inbound failed', msg.id, e))
    .finally(() => {
      if (queues.get(msg.from) === next) queues.delete(msg.from);
    });
  queues.set(msg.from, next);
}

async function identify(phone: string) {
  const { data: trainer } = await db.from('trainers').select('*').eq('whatsapp_number', phone).maybeSingle();
  if (trainer) return { role: 'trainer' as const, trainer, client: null };
  const { data: clients } = await db
    .from('clients')
    .select('*, trainers(*)')
    .eq('phone', phone)
    .is('deleted_at', null)
    .neq('status', 'archived')
    .order('updated_at', { ascending: false })
    .limit(1);
  const c = clients?.[0] as any;
  if (c) return { role: 'client' as const, trainer: c.trainers, client: c };
  return null;
}

/**
 * A number the system doesn't know: give it its own client profile with the bot's
 * trainer, then onboarding (consent first) runs on this and the following messages.
 * Only when exactly one trainer uses this bot, so the client can't land with the wrong trainer.
 */
async function registerNewClient(msg: InboundMessage) {
  if (!config.autoCreateClients) return null;
  const { data: trainers } = await db.from('trainers').select('*').not('whatsapp_number', 'is', null).limit(2);
  if (trainers?.length !== 1) return null;
  const trainer = trainers[0] as any;
  const name = (msg.name ?? '').trim().slice(0, 80) || `New client ${msg.from}`;
  const res = await db.from('clients').insert({
    trainer_id: trainer.id,
    full_name: name,
    phone: msg.from,
    consent_details: { onboarding_started_at: new Date().toISOString(), created_from: 'whatsapp', name_from_whatsapp: Boolean(msg.name) },
  }).select('*').single();
  if (res.error) {
    // 23505: created by a parallel message a moment ago
    if (res.error.code === '23505') return identify(msg.from);
    throw new Error(res.error.message);
  }
  await notifyTrainer(trainer, `🆕 New client on WhatsApp: *${name}* (${msg.from}). I've created their profile and I'm asking for consent and their details now.`);
  return { role: 'client' as const, trainer, client: res.data as any };
}

async function transcribe(data: Buffer, mimeType: string) {
  const file = await toFile(data, `voice${EXT[mimeType.split(';')[0]] ?? '.ogg'}`, { type: mimeType });
  const r = await openai.audio.transcriptions.create({ model: config.openai.transcribeModel, file });
  return r.text;
}

export async function handleInbound(msg: InboundMessage) {
  const who = (await identify(msg.from)) ?? (await registerNewClient(msg));
  if (!who) {
    await sendText(msg.from, "Hi! This number isn't linked to a trainer account yet. Please ask your trainer to add you.").catch(() => {});
    return;
  }
  const { role, trainer, client } = who;

  // Idempotency: Meta retries webhooks; the unique wa_message_id stops double processing.
  const logged = await db
    .from('whatsapp_messages')
    .insert({
      trainer_id: trainer.id,
      client_id: client?.id ?? null,
      wa_message_id: msg.id,
      direction: 'inbound',
      from_number: msg.from,
      to_number: config.whatsapp.phoneNumberId,
      type: msg.type === 'other' ? 'text' : msg.type,
      body: msg.text ?? msg.caption ?? null,
      sent_at: msg.timestamp.toISOString(),
    })
    .select('id')
    .single();
  if (logged.error) {
    if (logged.error.code === '23505') return; // duplicate delivery
    throw new Error(logged.error.message);
  }
  await markRead(msg.id);

  let text = msg.text ?? '';
  const patch: Record<string, unknown> = {};

  if (msg.mediaId && ['audio', 'video', 'image', 'document'].includes(msg.type)) {
   try {
    const { data, mimeType } = await downloadMedia(msg.mediaId);
    let base = mimeType.split(';')[0].trim().toLowerCase();
    // The download may report a generic type; the webhook's own mime type is then more precise.
    if (base === 'application/octet-stream' && msg.mimeType) base = msg.mimeType.split(';')[0].trim().toLowerCase();
    const isVideo = msg.type === 'video' || base.startsWith('video/') || (msg.type === 'document' && VIDEO_FILE_EXT.test(msg.filename ?? ''));
    const bucket = msg.type === 'audio' ? 'voice-notes' : isVideo ? 'client-videos' : 'client-images';
    if (bucket === 'client-videos') {
      const byExt = msg.filename?.match(VIDEO_FILE_EXT)?.[1]?.toLowerCase();
      if (!VIDEO_TYPES.has(base) && byExt) base = Object.keys(EXT).find((k) => EXT[k] === `.${byExt === 'mpg' ? 'mpeg' : byExt}`) ?? base;
      if (!VIDEO_TYPES.has(base)) {
        throw new MediaRejected(`That video format (${base || 'unknown'}) isn't supported. Please send it as a normal WhatsApp video (MP4 or MOV).`);
      }
      if (data.length === 0) throw new MediaRejected('That video arrived empty. Please send it again.');
      if (data.length > config.video.maxBytes) {
        throw new MediaRejected(`That video is ${(data.length / 1048576).toFixed(0)} MB; the limit is ${Math.round(config.video.maxBytes / 1048576)} MB. Please trim it to one set (under ${config.video.maxSeconds} seconds) and send it again.`);
      }
    }
    // Client media goes straight into their folder; trainer media waits in the inbox until the agent files it.
    const folder = role === 'client' ? `${trainer.id}/${client!.id}/from-client` : `${trainer.id}/_inbox`;
    const path = `${folder}/${msg.id.replace(/[^\w.-]/g, '')}${EXT[base] ?? ''}`;
    const up = await db.storage.from(bucket).upload(path, data, { contentType: base, upsert: true });
    if (up.error) throw new Error(`storage upload failed: ${up.error.message}`);
    patch.media_path = `${bucket}:${path}`;

    if (msg.type === 'audio') {
      const transcript = await transcribe(data, base);
      patch.transcript = transcript;
      text = `[voice note media_ref=${bucket}:${path}] Transcript: ${transcript}`;
    } else if (role === 'trainer') {
      const kind = bucket === 'client-videos' ? 'video' : 'image';
      text = `[${kind} media_ref=${bucket}:${path}] ${msg.caption ?? ''}`.trim();
    } else {
      if (bucket === 'client-videos') {
        const ins = await db.from('videos').insert({
          trainer_id: trainer.id, client_id: client!.id, storage_path: path, exercise_hint: msg.caption ?? null, status: 'uploaded',
          source: 'client_whatsapp', wa_media_id: msg.mediaId, mime_type: base, size_bytes: data.length, recorded_at: msg.timestamp.toISOString(),
        });
        if (ins.error) throw new Error(`video queue failed: ${ins.error.message}`);
        void wakeVideoWorker();
        await db.from('whatsapp_messages').update(patch).eq('id', logged.data.id);
        // Answer straight away; the video worker sends the full analysis when it is ready.
        const ack = `🎥 Got your video${msg.caption ? ` (“${msg.caption.trim().slice(0, 60)}”)` : ''}! I'm analysing your exercise form now — you'll get your results here in a minute or two.`;
        await logOutbound(trainer.id, client!.id, msg.from, ack, await sendText(msg.from, ack));
        return;
      } else {
        await db.from('client_photos').insert({ trainer_id: trainer.id, client_id: client!.id, storage_path: path, caption: msg.caption ?? null });
        text = `[The client sent a photo; it was saved to their folder.] ${msg.caption ?? ''}`;
      }
    }
   } catch (e: any) {
    // Never fail silently: tell the sender what happened.
    console.error('media failed', msg.id, e?.status ?? '', e?.message?.slice(0, 300));
    if (Object.keys(patch).length) await db.from('whatsapp_messages').update(patch).eq('id', logged.data.id);
    const what = msg.type === 'audio' ? 'voice note' : msg.type;
    const why = e?.status === 429 ? ' (the speech-to-text service has reached its limit for now)' : '';
    const t = e instanceof MediaRejected
      ? `⚠️ ${e.message}`
      : role === 'trainer'
      ? `⚠️ I couldn't read that ${what}${why}. Please type it, or try again in a minute.`
      : `⚠️ Sorry, I couldn't receive that ${what}. Please try again, or type your message.`;
    await logOutbound(trainer.id, client?.id ?? null, msg.from, t, await sendText(msg.from, t));
    return;
   }
  }
  if (msg.type === 'other') text = '[Unsupported message type]';
  if (Object.keys(patch).length) await db.from('whatsapp_messages').update(patch).eq('id', logged.data.id);

  const ctx: Ctx = { trainer, client: client ?? undefined, phone: msg.from, messageId: logged.data.id };

  // WhatsApp Flow completed: the endpoint already saved everything; nothing to answer.
  if (msg.replyId === 'flow_completed') return;

  // Client directory / profile cards: list taps, menu numbers and "open <client>" are
  // answered directly (no AI), using the client id carried in the tapped option.
  if (role === 'trainer') {
    // Voice notes count as typed: "add new client Qasim" or a form answer works spoken too.
    const spoken = msg.type === 'audio' ? String(patch.transcript ?? '').trim() : '';
    const typed = msg.type === 'text' || msg.type === 'interactive' ? text : spoken || undefined;
    // Inside a form, typed numbers are answers ("10 sessions"); elsewhere "2" picks option 2 of the last menu.
    const replyId = msg.replyId ?? (formActive(msg.from) || spoken ? undefined : menuNumber(msg.from, typed));
    // A new command ("add new client Ali") starts that form, even in the middle of another one.
    const intent = !replyId && typed ? formIntent(typed) : null;
    const shown =
      (intent && intent !== 'quick' ? await startForm(trainer, msg.from, intent, undefined, typed) : null) ??
      (await handleForm(trainer, msg.from, { text: typed, replyId })) ??
      (await handleTrainerMenu(trainer, msg.from, { text: typed, replyId: replyId ?? (intent === 'quick' ? 'cm_quick' : undefined) }));
    if (shown) {
      await rememberExchange(msg.from, ctx, 'trainer', text || `[tapped ${msg.replyId}]`, `[${shown}]`);
      return;
    }
  }

  let reply: string;
  try {
  if (role === 'trainer') {
    reply = await runAgent({ role, system: trainerSystemPrompt(trainer), tools: trainerTools, ctx, userText: text });
  } else if (needsOnboarding(client)) {
    // Consent and profile questions first; booking tools only once consent is given.
    const tools = client.consent_given_at ? [...onboardingTools, ...clientTools] : [...onboardingTools, ...clientTools.filter((t) => t.name === 'message_trainer')];
    reply = await runAgent({ role, system: onboardingPrompt(trainer, client), tools, ctx, userText: text });
  } else {
    reply = await runAgent({ role, system: clientSystemPrompt(trainer, client), tools: clientTools, ctx, userText: text });
  }

  } catch (e: any) {
    // The AI is unavailable (e.g. the provider's daily limit): say so instead of staying silent.
    console.error('agent failed', msg.id, e?.status ?? '', e?.message?.slice(0, 200));
    const limit = e?.status === 429;
    const note = limit ? "⚠️ The AI assistant has reached its usage limit for now, so I couldn't understand that message." : "⚠️ Sorry, I couldn't process that message.";
    if (role === 'trainer') {
      const { buttons } = await import('./clientMenu.js');
      await buttons(trainer, msg.from, `${note}\n\nMenus and quick actions still work.`, [{ id: 'cm_home', title: '🏠 Main menu' }, { id: 'cm_quick', title: '⚡ Quick actions' }]);
    } else {
      const t = `${note} Please try again later — your trainer has been notified.`;
      await logOutbound(trainer.id, client?.id ?? null, msg.from, t, await sendText(msg.from, t));
    }
    return;
  }
  if (ctx.interactiveSent) return; // a tool already answered with an interactive card
  const ids = await sendText(msg.from, reply);
  await logOutbound(trainer.id, client?.id ?? null, msg.from, reply, ids);
}
