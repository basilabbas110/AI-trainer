import { DateTime } from 'luxon';
import { config } from './config.js';
import { db } from './clients.js';
import { autoSessionSummaries, issueMissingInvoices } from './business.js';
import { monthlyPdf, periodData, weeklySummaryText } from './reports.js';
import { logOutbound, notifyTrainer, wakeVideoWorker } from './services.js';
import { fmtDateTime, fmtMoney } from './time.js';
import { sendText, sendTextOrTemplate } from './whatsapp.js';

/**
 * Background jobs, run every minute by one server instance:
 *  1. send due reminders
 *  2. create reminders: attendance check, renewals, overdue payments
 *  3. weekly digest (Monday 08:00 local) and monthly PDFs (1st, 07:00 local)
 *  4. a summary after every completed session, sent to the trainer
 *  5. a PDF invoice for every paid payment
 *  6. a warning when exercise videos are not picked up by the video worker
 * Every created reminder has a dedupe_key, so running twice never double-sends.
 */
export function startScheduler() {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await createAutomaticReminders();
      await sendDueReminders();
      await periodicReports();
      await autoSessionSummaries();
      await issueMissingInvoices();
      await stalledVideos();
    } catch (e) {
      console.error('scheduler tick failed', e);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 5_000);
  setInterval(tick, 60_000);
}

/**
 * A video still waiting after 10 minutes means no video worker is running (or it is
 * overloaded). Say so once per video instead of leaving the client waiting in silence.
 * The worker clears `error` when it processes the video.
 */
const STALL_MARK = 'stalled: waiting for the video worker';
let lastKeepAlive = 0;
async function stalledVideos() {
  const every = config.video.workerKeepAliveHours * 3600_000;
  if (every > 0 && Date.now() - lastKeepAlive > every) {
    lastKeepAlive = Date.now();
    await wakeVideoWorker();
  }
  // Videos waiting for a minute or more: nudge the worker (it may have gone to sleep).
  const { count } = await db.from('videos').select('id', { count: 'exact', head: true })
    .eq('status', 'uploaded').lt('created_at', new Date(Date.now() - 60_000).toISOString())
    .gt('created_at', new Date(Date.now() - 24 * 3600_000).toISOString());
  if (count) await wakeVideoWorker();
  const { data } = await db
    .from('videos')
    .select('id, trainer_id, source, created_at, trainers(full_name, whatsapp_number), clients(id, full_name, phone)')
    .eq('status', 'uploaded')
    .eq('attempts', 0)
    .is('error', null)
    .lt('created_at', new Date(Date.now() - 10 * 60_000).toISOString())
    .gt('created_at', new Date(Date.now() - 24 * 3600_000).toISOString())
    .limit(20);
  for (const v of (data ?? []) as any[]) {
    // Claim the warning first so two server instances never both send it.
    const { data: marked } = await db.from('videos').update({ error: STALL_MARK }).eq('id', v.id).is('error', null).select('id');
    if (!marked?.length) continue;
    await notifyTrainer(v.trainers, `⚠️ A video from *${v.clients?.full_name ?? 'a client'}* has been waiting more than 10 minutes for analysis. The video worker does not seem to be running – please check the video-worker service on Render. It will be analysed automatically once the worker is up.`);
    if (v.source === 'client_whatsapp' && v.clients?.phone) {
      const t = `Sorry, your video analysis is taking longer than usual. It's saved and you'll get your results here as soon as it's done – ${v.trainers?.full_name ?? 'your trainer'} has been told.`;
      await logOutbound(v.trainer_id, v.clients.id, v.clients.phone, t, await sendText(v.clients.phone, t).catch(() => []));
    }
  }
}

async function sendDueReminders() {
  const { data: due } = await db
    .from('reminders')
    .select('*, clients(full_name, phone), trainers(full_name, business_name, whatsapp_number, timezone), bookings(starts_at, status), payments(amount, currency, due_on, stripe_checkout_url, status), session_packages(sessions_remaining, status)')
    .eq('status', 'pending')
    .lte('scheduled_for', new Date().toISOString())
    .order('scheduled_for')
    .limit(50);

  for (const r of (due ?? []) as any[]) {
    const tr = r.trainers;
    const first = r.clients?.full_name?.split(' ')[0] ?? '';
    const to = r.recipient === 'trainer' ? tr?.whatsapp_number : r.clients?.phone;
    let body: string | null = r.payload?.text ?? null;

    if (!body) {
      switch (r.type) {
        case 'session':
          if (!r.bookings || !['scheduled', 'confirmed'].includes(r.bookings.status)) body = null;
          else body = `Hi ${first}! Reminder: your session with ${tr.business_name ?? tr.full_name} is ${fmtDateTime(r.bookings.starts_at, tr.timezone)}. Reply here if you need to change it.`;
          break;
        case 'payment_due':
          if (r.payments?.status !== 'pending') body = null;
          else
            body = r.recipient === 'client'
              ? `Hi ${first}, a friendly reminder that ${fmtMoney(r.payments.amount, r.payments.currency)} is due${r.payments.due_on ? ` (${r.payments.due_on})` : ''}.${r.payments.stripe_checkout_url ? `\nPay by card: ${r.payments.stripe_checkout_url}` : ''}`
              : `💰 ${r.clients.full_name} still owes ${fmtMoney(r.payments.amount, r.payments.currency)}${r.payments.due_on ? ` (due ${r.payments.due_on})` : ''}.`;
          break;
        case 'renewal':
          body = r.recipient === 'client'
            ? `Hi ${first}, you have ${r.session_packages?.sessions_remaining ?? 0} session(s) left in your package. Reply here to renew.`
            : `🔁 ${r.clients.full_name} has ${r.session_packages?.sessions_remaining ?? 0} session(s) left. Want me to send a renewal payment link?`;
          break;
        case 'missed_session':
          if (!r.bookings || !['scheduled', 'confirmed'].includes(r.bookings.status)) body = null;
          else body = `🕔 Did ${r.clients.full_name} attend the session ${fmtDateTime(r.bookings.starts_at, tr.timezone)}? Reply e.g. "${first} attended" or "${first} no-show".`;
          break;
      }
    }

    if (!body || !to) {
      await db.from('reminders').update({ status: 'cancelled', error: !to ? 'no recipient number' : 'no longer relevant' }).eq('id', r.id);
      continue;
    }
    try {
      const ids = r.recipient === 'trainer' ? await sendText(to, body) : await sendTextOrTemplate(to, body);
      await logOutbound(r.trainer_id, r.client_id, to, body, ids);
      await db.from('reminders').update({ status: 'sent', sent_at: new Date().toISOString() }).eq('id', r.id);
    } catch (e: any) {
      await db.from('reminders').update({ status: 'failed', error: e.message }).eq('id', r.id);
    }
  }
}

async function createAutomaticReminders() {
  const now = DateTime.now();
  const rows: any[] = [];

  // Attendance check 30 minutes after a session that is still open
  const { data: open } = await db
    .from('bookings')
    .select('id, trainer_id, client_id, starts_at')
    .in('status', ['scheduled', 'confirmed'])
    .lt('ends_at', now.minus({ minutes: 30 }).toUTC().toISO()!)
    .gt('ends_at', now.minus({ days: 3 }).toUTC().toISO()!);
  for (const b of open ?? []) {
    rows.push({ trainer_id: b.trainer_id, client_id: b.client_id, booking_id: b.id, type: 'missed_session', recipient: 'trainer', scheduled_for: now.toISO(), dedupe_key: `attendance:${b.id}` });
  }

  // Renewals: package down to its last session
  const { data: low } = await db
    .from('session_packages')
    .select('id, trainer_id, client_id, sessions_remaining')
    .eq('status', 'active')
    .lte('sessions_remaining', 1);
  for (const p of low ?? []) {
    rows.push({ trainer_id: p.trainer_id, client_id: p.client_id, package_id: p.id, type: 'renewal', recipient: 'trainer', scheduled_for: now.toISO(), dedupe_key: `renewal:${p.id}:trainer` });
    rows.push({ trainer_id: p.trainer_id, client_id: p.client_id, package_id: p.id, type: 'renewal', recipient: 'client', scheduled_for: now.toISO(), dedupe_key: `renewal:${p.id}:client` });
  }

  // Overdue payments: remind the client on the due date and again every 7 days, tell the trainer once
  const { data: overdue } = await db
    .from('payments')
    .select('id, trainer_id, client_id, due_on')
    .eq('status', 'pending')
    .lte('due_on', now.toISODate()!);
  for (const p of overdue ?? []) {
    const weeksLate = Math.floor(now.diff(DateTime.fromISO(p.due_on), 'days').days / 7);
    rows.push({ trainer_id: p.trainer_id, client_id: p.client_id, payment_id: p.id, type: 'payment_due', recipient: 'client', scheduled_for: now.toISO(), dedupe_key: `payment:${p.id}:client:${weeksLate}` });
    rows.push({ trainer_id: p.trainer_id, client_id: p.client_id, payment_id: p.id, type: 'payment_due', recipient: 'trainer', scheduled_for: now.toISO(), dedupe_key: `payment:${p.id}:trainer` });
  }

  if (rows.length) await db.from('reminders').upsert(rows, { onConflict: 'dedupe_key', ignoreDuplicates: true });
}

async function periodicReports() {
  const { data: trainers } = await db.from('trainers').select('*').not('whatsapp_number', 'is', null);
  for (const t of trainers ?? []) {
    const local = DateTime.now().setZone(t.timezone);

    // Weekly digest — Mondays from 08:00
    if (local.weekday === 1 && local.hour >= 8) {
      const key = `weekly-digest:${t.id}:${local.toISODate()}`;
      const claimed = await db.from('reminders').insert({ trainer_id: t.id, type: 'custom', recipient: 'trainer', scheduled_for: local.toISO(), status: 'sent', sent_at: new Date().toISOString(), dedupe_key: key });
      if (!claimed.error) {
        const from = local.minus({ days: 7 }).toISODate()!;
        const to = local.minus({ days: 1 }).toISODate()!;
        const { data: clients } = await db.from('clients').select('*').eq('trainer_id', t.id).eq('status', 'active').is('deleted_at', null);
        const parts: string[] = [];
        for (const c of clients ?? []) {
          const d = await periodData(t, c, from, to);
          if (!d.sessions.booked && !d.exerciseProgress.length) continue;
          parts.push(weeklySummaryText(d));
          await db.from('reports').insert({ trainer_id: t.id, client_id: c.id, type: 'weekly', period_start: from, period_end: to, content: d as any });
        }
        if (parts.length) await sendText(t.whatsapp_number, `📊 *Weekly client summaries*\n\n${parts.join('\n\n')}`).catch(() => {});
      }
    }

    // Monthly PDFs — 1st of the month from 07:00, for every client active last month
    if (local.day === 1 && local.hour >= 7) {
      const month = local.minus({ months: 1 }).toFormat('yyyy-LL');
      const key = `monthly-pdfs:${t.id}:${month}`;
      const claimed = await db.from('reminders').insert({ trainer_id: t.id, type: 'custom', recipient: 'trainer', scheduled_for: local.toISO(), status: 'sent', sent_at: new Date().toISOString(), dedupe_key: key });
      if (!claimed.error) {
        const { data: clients } = await db.from('clients').select('*').eq('trainer_id', t.id).eq('status', 'active').is('deleted_at', null);
        let n = 0;
        for (const c of clients ?? []) {
          try {
            await monthlyPdf(t, c, month);
            n++;
          } catch (e) {
            console.warn('monthly pdf failed', c.id, e);
          }
        }
        if (n) await sendText(t.whatsapp_number, `📄 ${n} monthly PDF report(s) for ${month} are ready in your dashboard. Ask me to send any of them.`).catch(() => {});
      }
    }
  }
}
