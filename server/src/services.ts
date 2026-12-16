import { DateTime } from 'luxon';
import { config } from './config.js';
import { db, must } from './clients.js';
import { syncBooking } from './google.js';
import { fmtDateTime } from './time.js';
import { sendText } from './whatsapp.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

/**
 * Resolves a client by id or by name. Throws a helpful error when the name is
 * unknown or ambiguous, so the agent asks the trainer instead of guessing.
 */
export async function resolveClient(trainerId: string, ref: string): Promise<any> {
  if (!ref) throw new Error('Which client? Please give a name.');
  if (UUID.test(ref)) {
    const { data: c } = await db.from('clients').select('*').eq('trainer_id', trainerId).eq('id', ref).is('deleted_at', null).maybeSingle();
    if (!c) throw new Error('Client not found.');
    return c;
  }
  const matches = must(await db.rpc('find_client', { p_trainer_id: trainerId, p_query: ref.trim() })) as any[];
  if (!matches?.length) throw new Error(`No client called "${ref}". Ask the trainer whether to create them.`);
  const exact = matches.filter((m) => m.full_name.toLowerCase() === ref.trim().toLowerCase());
  const pick =
    exact.length === 1
      ? exact[0]
      : matches.length === 1 || matches[0].similarity - (matches[1]?.similarity ?? 0) > 0.25
        ? matches[0]
        : null;
  if (!pick) {
    throw new Error(
      `"${ref}" matches several clients: ${matches.map((m) => m.full_name).join(', ')}. Ask the trainer which one (use the client_id next time).` +
        ` IDs: ${matches.map((m) => `${m.full_name}=${m.client_id}`).join('; ')}`,
    );
  }
  return must(await db.from('clients').select('*').eq('id', pick.client_id).single());
}

export async function clientBalance(clientId: string) {
  const { data } = await db.from('client_session_balance').select('*').eq('client_id', clientId).maybeSingle();
  return {
    sessions_purchased: Number(data?.sessions_purchased ?? 0),
    sessions_used: Number(data?.sessions_used ?? 0),
    sessions_remaining: Number(data?.sessions_remaining ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Exercises
// ---------------------------------------------------------------------------

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export async function listExercises(trainerId: string) {
  return must(await db.from('exercises').select('*').or(`trainer_id.is.null,trainer_id.eq.${trainerId}`)) as any[];
}

/** Finds an exercise by name or alias; creates a trainer-specific one when nothing matches. */
export async function resolveExercise(trainerId: string, name: string, create = true): Promise<any | null> {
  const all = await listExercises(trainerId);
  const n = norm(name);
  const exact = all.find((e) => norm(e.name) === n || (e.aliases ?? []).some((a: string) => norm(a) === n));
  if (exact) return exact;
  const partial = all.filter((e) => norm(e.name).includes(n) || n.includes(norm(e.name)));
  if (partial.length === 1) return partial[0];
  if (!create) return null;
  const pretty = name.trim().replace(/\b\w/g, (c) => c.toUpperCase());
  return must(await db.from('exercises').insert({ trainer_id: trainerId, name: pretty }).select('*').single());
}

// ---------------------------------------------------------------------------
// Bookings
// ---------------------------------------------------------------------------

export class SlotUnavailable extends Error {}

export async function createBooking(opts: {
  trainer: any;
  client: any;
  start: DateTime;
  minutes?: number;
  source?: string;
  location?: string;
  seriesId?: string;
  force?: boolean; // book even outside working hours (never overrides double-booking)
}) {
  const { trainer, client } = opts;
  const minutes = opts.minutes ?? trainer.default_session_minutes ?? 60;
  const startsAt = opts.start.toUTC().toISO()!;
  const endsAt = opts.start.plus({ minutes }).toUTC().toISO()!;

  if (!opts.force) {
    const free = must(
      await db.rpc('is_slot_available', { p_trainer_id: trainer.id, p_starts_at: startsAt, p_ends_at: endsAt }),
    );
    if (!free) {
      const clash = await conflictingBooking(trainer.id, startsAt, endsAt);
      throw new SlotUnavailable(
        clash
          ? `That time clashes with ${clash.clients?.full_name}'s session at ${fmtDateTime(clash.starts_at, trainer.timezone)}.`
          : 'That time is outside the working hours or blocked. Ask the trainer to confirm, then retry with force=true.',
      );
    }
  }

  const res = await db
    .from('bookings')
    .insert({
      trainer_id: trainer.id,
      client_id: client.id,
      starts_at: startsAt,
      ends_at: endsAt,
      source: opts.source ?? 'trainer_whatsapp',
      location: opts.location ?? null,
      series_id: opts.seriesId ?? null,
    })
    .select('*')
    .single();
  if (res.error) {
    if (res.error.code === '23P01' || res.error.message.includes('bookings_no_overlap')) {
      throw new SlotUnavailable('That time overlaps another session.');
    }
    throw new Error(res.error.message);
  }
  const booking = res.data;
  // Session reminders are created by the bookings_session_reminders database trigger.
  await syncBooking(trainer, booking, client.full_name);
  return booking;
}

async function conflictingBooking(trainerId: string, startsAt: string, endsAt: string) {
  const { data } = await db
    .from('bookings')
    .select('id, starts_at, ends_at, clients(full_name)')
    .eq('trainer_id', trainerId)
    .in('status', ['scheduled', 'confirmed'])
    .lt('starts_at', endsAt)
    .gt('ends_at', startsAt)
    .limit(1);
  return (data?.[0] as any) ?? null;
}

export async function cancelReminders(bookingId: string) {
  await db.from('reminders').update({ status: 'cancelled' }).eq('booking_id', bookingId).eq('status', 'pending');
}

export async function updateBookingStatus(trainer: any, bookingId: string, status: string, extra: Record<string, unknown> = {}) {
  const booking = must(
    await db
      .from('bookings')
      .update({ status, ...extra })
      .eq('id', bookingId)
      .eq('trainer_id', trainer.id)
      .select('*, clients(full_name, phone)')
      .single(),
  );
  if (status === 'cancelled' || status === 'no_show' || status === 'completed') await cancelReminders(bookingId);
  await syncBooking(trainer, booking, (booking as any).clients?.full_name ?? 'Client');
  return booking as any;
}

/** Free slots for one local day, at the trainer's session length, on a 30-minute grid. */
export async function availableSlots(trainer: any, date: string, minutes?: number): Promise<DateTime[]> {
  const zone = trainer.timezone;
  const day = DateTime.fromISO(date, { zone }).startOf('day');
  if (!day.isValid) throw new Error('Invalid date');
  const len = minutes ?? trainer.default_session_minutes ?? 60;
  const weekday = day.weekday % 7; // luxon: Mon=1..Sun=7 → 0=Sunday

  const [rules, blocks, bookings] = await Promise.all([
    db.from('availability_rules').select('*').eq('trainer_id', trainer.id).eq('weekday', weekday),
    db
      .from('availability_exceptions')
      .select('*')
      .eq('trainer_id', trainer.id)
      .lt('starts_at', day.endOf('day').toUTC().toISO()!)
      .gt('ends_at', day.toUTC().toISO()!),
    db
      .from('bookings')
      .select('starts_at, ends_at')
      .eq('trainer_id', trainer.id)
      .in('status', ['scheduled', 'confirmed'])
      .lt('starts_at', day.endOf('day').toUTC().toISO()!)
      .gt('ends_at', day.toUTC().toISO()!),
  ]);

  const windows: [DateTime, DateTime][] = (rules.data ?? []).map((r: any) => [
    day.set(timeParts(r.start_time)),
    day.set(timeParts(r.end_time)),
  ]);
  for (const x of blocks.data ?? []) {
    if (x.is_available) windows.push([DateTime.fromISO(x.starts_at).setZone(zone), DateTime.fromISO(x.ends_at).setZone(zone)]);
  }
  const busy: [DateTime, DateTime][] = [
    ...(bookings.data ?? []).map((b: any) => [DateTime.fromISO(b.starts_at), DateTime.fromISO(b.ends_at)] as [DateTime, DateTime]),
    ...(blocks.data ?? [])
      .filter((x: any) => !x.is_available)
      .map((x: any) => [DateTime.fromISO(x.starts_at), DateTime.fromISO(x.ends_at)] as [DateTime, DateTime]),
  ];

  const now = DateTime.now();
  const slots: DateTime[] = [];
  for (const [ws, we] of windows) {
    for (let s = ws; s.plus({ minutes: len }) <= we; s = s.plus({ minutes: 30 })) {
      const e = s.plus({ minutes: len });
      if (s < now.plus({ hours: 2 })) continue;
      if (busy.some(([bs, be]) => s < be && e > bs)) continue;
      if (!slots.some((x) => x.equals(s))) slots.push(s);
    }
  }
  return slots.sort((a, b) => a.toMillis() - b.toMillis());
}

function timeParts(t: string) {
  const [hour, minute] = t.split(':').map(Number);
  return { hour, minute, second: 0, millisecond: 0 };
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

/**
 * Ask the video worker to analyse waiting videos. Fire-and-forget: never throws, never waits.
 * On Google Cloud Run the worker analyses the queue *inside* this request (Cloud Run only gives
 * it CPU while a request is open), so the request is kept open for up to 15 minutes. A few
 * requests may be open at once: each one starts its own Cloud Run instance for parallel videos.
 */
let wakesInFlight = 0;
let lastGithubStart = 0;
export function wakeVideoWorker(reason: 'new' | 'retry' = 'new'): void {
  const v = config.video;
  if (v.githubToken && v.githubRepo) {
    // GitHub Actions: start the workflow. A run picks up every waiting video, so retries
    // (videos still waiting) are spaced out; a new video always gets a start request.
    const gap = reason === 'new' ? 10_000 : 4 * 60_000;
    if (Date.now() - lastGithubStart < gap) return;
    lastGithubStart = Date.now();
    fetch(`https://api.github.com/repos/${v.githubRepo}/actions/workflows/${v.githubWorkflow}/dispatches`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${v.githubToken}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      body: JSON.stringify({ ref: v.githubRef }),
      signal: AbortSignal.timeout(15_000),
    })
      .then(async (r) => {
        if (r.status !== 204) console.error('starting the GitHub video worker failed', r.status, (await r.text()).slice(0, 300));
      })
      .catch((e) => console.warn('starting the GitHub video worker failed:', e?.message));
    return;
  }
  if (!v.workerWakeUrl || wakesInFlight >= 3) return;
  wakesInFlight++;
  fetch(v.workerWakeUrl, {
    method: 'POST',
    headers: v.workerWakeToken ? { Authorization: `Bearer ${v.workerWakeToken}` } : {},
    signal: AbortSignal.timeout(15 * 60_000),
  })
    .then(async (r) => {
      if (r.status === 401) console.error('video worker rejected the wake token (check VIDEO_WORKER_WAKE_TOKEN)');
      await r.text();
    })
    .catch((e) => console.warn('video worker wake failed:', e?.message))
    .finally(() => wakesInFlight--);
}

export async function notifyTrainer(trainer: any, text: string) {
  if (!trainer.whatsapp_number) return;
  await sendText(trainer.whatsapp_number, text).catch((e) => console.warn('notifyTrainer failed', e.message));
}

export async function logOutbound(trainerId: string, clientId: string | null, to: string, body: string, ids: string[]) {
  const rows = ids.filter(Boolean).map((id) => ({
    trainer_id: trainerId,
    client_id: clientId,
    wa_message_id: id,
    direction: 'outbound',
    from_number: 'bot',
    to_number: to,
    type: 'text',
    body,
  }));
  if (rows.length) await db.from('whatsapp_messages').upsert(rows, { onConflict: 'wa_message_id', ignoreDuplicates: true });
}

export async function signedUrl(bucket: string, path: string, seconds = 7 * 24 * 3600) {
  const { data } = await db.storage.from(bucket).createSignedUrl(path, seconds);
  return data?.signedUrl ?? null;
}
