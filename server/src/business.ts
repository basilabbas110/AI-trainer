import PDFDocument from 'pdfkit';
import { DateTime } from 'luxon';
import { db, must } from './clients.js';
import { completeText, rememberOutbound, toWhatsApp } from './agent/runtime.js';
import { periodData } from './reports.js';
import { logOutbound } from './services.js';
import { fmtDate, fmtMoney } from './time.js';
import { sendText } from './whatsapp.js';

// =============================================================================
// Invoices
// =============================================================================

/**
 * Returns the invoice for a paid payment, creating the PDF the first time.
 * Numbers run per trainer and year: INV-2026-0001, INV-2026-0002, …
 */
export async function ensureInvoice(trainer: any, paymentId: string) {
  const existing = (await db.from('invoices').select('*').eq('payment_id', paymentId).maybeSingle()).data;
  if (existing?.pdf_path) return existing;

  const payment = must(
    await db.from('payments').select('*, clients(*), session_packages(name, sessions_total)').eq('id', paymentId).eq('trainer_id', trainer.id).single(),
  ) as any;
  if (payment.status !== 'paid') throw new Error('Invoices are issued for paid payments only. Mark the payment paid first.');
  const client = payment.clients;

  let invoice = existing;
  for (let attempt = 0; !invoice && attempt < 5; attempt++) {
    const year = DateTime.now().setZone(trainer.timezone).year;
    const { data: last } = await db.from('invoices').select('invoice_number').eq('trainer_id', trainer.id)
      .like('invoice_number', `INV-${year}-%`).order('invoice_number', { ascending: false }).limit(1);
    const next = Number(last?.[0]?.invoice_number?.split('-')[2] ?? 0) + 1;
    const res = await db.from('invoices').insert({
      trainer_id: trainer.id,
      client_id: payment.client_id,
      payment_id: payment.id,
      invoice_number: `INV-${year}-${String(next).padStart(4, '0')}`,
      amount: payment.amount,
      currency: payment.currency,
      issued_on: DateTime.now().setZone(trainer.timezone).toISODate(),
    }).select('*').single();
    if (res.error && res.error.code !== '23505') throw new Error(res.error.message); // 23505: number taken, retry
    invoice = res.data;
  }
  if (!invoice) throw new Error('Could not allocate an invoice number.');

  const pdf = await invoicePdf(trainer, client, payment, invoice);
  const path = `${trainer.id}/${client.id}/${invoice.id}.pdf`;
  must(await db.storage.from('invoices').upload(path, pdf, { contentType: 'application/pdf', upsert: true }), 'storage');
  return must(await db.from('invoices').update({ pdf_path: path }).eq('id', invoice.id).select('*').single()) as any;
}

export const invoiceFilename = (invoice: any) => `${invoice.invoice_number}.pdf`;

function invoicePdf(trainer: any, client: any, payment: any, invoice: any): Promise<Buffer> {
  const brand = (trainer.branding?.primary_color as string) ?? '#1F6F5C';
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  const W = doc.page.width;

  doc.rect(0, 0, W, 90).fill(brand);
  doc.fillColor('#FFFFFF').fontSize(20).text(trainer.business_name ?? trainer.full_name, 50, 30);
  doc.fontSize(11).text('Invoice', 50, 58);
  doc.fontSize(11).text(invoice.invoice_number, 0, 58, { align: 'right', width: W - 50 });

  doc.fillColor('#555555').fontSize(9);
  doc.text('BILLED TO', 50, 120);
  doc.text('ISSUED', 330, 120);
  doc.fillColor('#111111').fontSize(12);
  doc.text(client.full_name, 50, 134);
  doc.text(fmtDate(invoice.issued_on, trainer.timezone), 330, 134);
  doc.fontSize(10).fillColor('#555555');
  let y = 152;
  for (const line of [client.email, client.phone].filter(Boolean)) {
    doc.text(line, 50, y);
    y += 14;
  }

  const description = payment.session_packages
    ? `${payment.session_packages.name ?? 'Session package'} (${payment.session_packages.sessions_total} sessions)`
    : payment.notes || 'Personal training';

  y = 210;
  doc.moveTo(50, y).lineTo(W - 50, y).strokeColor('#DDDDDD').stroke();
  doc.fillColor('#555555').fontSize(9).text('DESCRIPTION', 50, y + 10).text('AMOUNT', 0, y + 10, { align: 'right', width: W - 50 });
  doc.fillColor('#111111').fontSize(11).text(description, 50, y + 30, { width: 330 });
  doc.text(fmtMoney(payment.amount, payment.currency), 0, y + 30, { align: 'right', width: W - 50 });
  y += 70;
  doc.moveTo(50, y).lineTo(W - 50, y).strokeColor('#DDDDDD').stroke();
  doc.fontSize(13).fillColor(brand).text('Total', 330, y + 12);
  doc.text(fmtMoney(payment.amount, payment.currency), 0, y + 12, { align: 'right', width: W - 50 });

  doc.fillColor('#555555').fontSize(10);
  const paidOn = payment.paid_at ? fmtDate(payment.paid_at, trainer.timezone) : '';
  doc.text(`Status: PAID${paidOn ? ` on ${paidOn}` : ''}${payment.method ? ` · ${String(payment.method).replace(/_/g, ' ')}` : ''}`, 50, y + 50);
  doc.text(`Thank you for training with ${trainer.business_name ?? trainer.full_name}.`, 50, y + 68);
  doc.end();
  return done;
}

/** Paid payments from the last 30 days that have no invoice yet: issue them (a few per run). */
export async function issueMissingInvoices() {
  const since = DateTime.now().minus({ days: 30 }).toUTC().toISO()!;
  const { data: paid } = await db.from('payments').select('id, trainer_id, invoices(id, pdf_path)').eq('status', 'paid').gte('paid_at', since).limit(200);
  const todo = (paid ?? []).filter((p: any) => !p.invoices?.length || !p.invoices[0].pdf_path).slice(0, 10);
  for (const p of todo as any[]) {
    try {
      const trainer = must(await db.from('trainers').select('*').eq('id', p.trainer_id).single());
      await ensureInvoice(trainer, p.id);
    } catch (e: any) {
      console.warn('invoice failed', p.id, e.message);
    }
  }
}

// =============================================================================
// Business analytics
// =============================================================================

const minutesBetween = (a: string, b: string) => Math.max(0, (Date.parse(b) - Date.parse(a)) / 60000);

/** Revenue, retention, attendance and utilisation for the last `days` days, compared with the period before. */
export async function businessAnalytics(trainer: any, days = 30) {
  const zone = trainer.timezone;
  const now = DateTime.now().setZone(zone);
  const from = now.minus({ days }).startOf('day');
  const prevFrom = from.minus({ days });
  const iso = (d: DateTime) => d.toUTC().toISO()!;

  const [bookingsQ, upcomingQ, rulesQ, exceptionsQ, clientsQ, paidQ, pendingQ, fxQ] = await Promise.all([
    db.from('bookings').select('client_id, starts_at, ends_at, status, clients(full_name)').eq('trainer_id', trainer.id)
      .gte('starts_at', iso(prevFrom)).lte('starts_at', iso(now)),
    db.from('bookings').select('client_id').eq('trainer_id', trainer.id).in('status', ['scheduled', 'confirmed']).gt('starts_at', iso(now)),
    db.from('availability_rules').select('weekday, start_time, end_time').eq('trainer_id', trainer.id),
    db.from('availability_exceptions').select('starts_at, ends_at, is_available').eq('trainer_id', trainer.id)
      .lt('starts_at', iso(now)).gt('ends_at', iso(from)),
    db.from('clients').select('id, status, created_at').eq('trainer_id', trainer.id).is('deleted_at', null),
    db.from('payments').select('client_id, amount, currency, paid_at').eq('trainer_id', trainer.id).eq('status', 'paid').gte('paid_at', iso(prevFrom)),
    db.from('payments').select('amount, currency').eq('trainer_id', trainer.id).eq('status', 'pending'),
    db.from('fx_rates').select('*').eq('quote_currency', trainer.default_currency).order('rate_date', { ascending: false }),
  ]);
  const bookings = (bookingsQ.data ?? []) as any[];
  const inCur = bookings.filter((b) => b.starts_at >= iso(from));
  const inPrev = bookings.filter((b) => b.starts_at < iso(from));
  const count = (list: any[], s: string) => list.filter((b) => b.status === s).length;

  // Attendance: completed vs no-show
  const completed = count(inCur, 'completed');
  const noShows = count(inCur, 'no_show');
  const attendanceRate = completed + noShows ? Math.round((completed / (completed + noShows)) * 100) : null;

  // Retention: clients trained in the previous period who trained again in this one (or have a booking coming up)
  const prevClients = new Set(inPrev.filter((b) => b.status === 'completed').map((b) => b.client_id));
  const activeNow = new Set([
    ...inCur.filter((b) => ['completed', 'scheduled', 'confirmed'].includes(b.status)).map((b) => b.client_id),
    ...((upcomingQ.data ?? []) as any[]).map((b) => b.client_id),
  ]);
  const retained = [...prevClients].filter((id) => activeNow.has(id)).length;
  const retentionRate = prevClients.size ? Math.round((retained / prevClients.size) * 100) : null;

  // Utilisation: session time held (completed, no-show or still open) / working time offered
  let availableMin = 0;
  for (let d = from; d < now; d = d.plus({ days: 1 })) {
    for (const r of (rulesQ.data ?? []) as any[]) {
      if (r.weekday !== d.weekday % 7) continue;
      const [sh, sm] = r.start_time.split(':').map(Number);
      const [eh, em] = r.end_time.split(':').map(Number);
      availableMin += eh * 60 + em - (sh * 60 + sm);
    }
  }
  for (const x of (exceptionsQ.data ?? []) as any[]) {
    const s = x.starts_at < iso(from) ? iso(from) : x.starts_at;
    const e = x.ends_at > iso(now) ? iso(now) : x.ends_at;
    availableMin += (x.is_available ? 1 : -1) * minutesBetween(s, e);
  }
  availableMin = Math.max(0, availableMin);
  const heldMin = inCur.filter((b) => b.status !== 'cancelled').reduce((a, b) => a + minutesBetween(b.starts_at, b.ends_at), 0);
  const utilisationRate = availableMin ? Math.min(100, Math.round((heldMin / availableMin) * 100)) : null;

  // Revenue per currency (records stay in their own currency) + optional consolidation
  const base = trainer.default_currency;
  const fx = (fxQ.data ?? []) as any[];
  const rate = (c: string) => (c === base ? 1 : fx.find((r) => r.base_currency === c)?.rate);
  const paid = (paidQ.data ?? []) as any[];
  const sum = (list: any[]) => {
    const m = new Map<string, number>();
    for (const p of list) m.set(p.currency, (m.get(p.currency) ?? 0) + Number(p.amount));
    return m;
  };
  const consolidate = (m: Map<string, number>) =>
    [...m.entries()].every(([c]) => rate(c) !== undefined) ? [...m.entries()].reduce((a, [c, v]) => a + v * Number(rate(c)), 0) : null;
  const revCur = sum(paid.filter((p) => p.paid_at >= iso(from)));
  const revPrev = sum(paid.filter((p) => p.paid_at < iso(from)));
  const owed = sum((pendingQ.data ?? []) as any[]);
  const consCur = consolidate(revCur);
  const consPrev = consolidate(revPrev);

  const clients = (clientsQ.data ?? []) as any[];
  const perClient = new Map<string, { name: string; sessions: number }>();
  for (const b of inCur.filter((b) => b.status === 'completed')) {
    const e = perClient.get(b.client_id) ?? { name: b.clients?.full_name ?? 'Client', sessions: 0 };
    e.sessions++;
    perClient.set(b.client_id, e);
  }

  return {
    period: { days, from: from.toISODate(), to: now.toISODate() },
    revenue: {
      by_currency: [...revCur.entries()].map(([currency, amount]) => ({ currency, amount })),
      consolidated: consCur,
      consolidated_previous: consPrev,
      change_pct: consCur !== null && consPrev ? Math.round(((consCur - consPrev) / consPrev) * 100) : null,
      base_currency: base,
      outstanding_by_currency: [...owed.entries()].map(([currency, amount]) => ({ currency, amount })),
      paying_clients: new Set(paid.filter((p) => p.paid_at >= iso(from)).map((p) => p.client_id)).size,
    },
    clients: {
      active: clients.filter((c) => c.status === 'active').length,
      new: clients.filter((c) => c.created_at >= iso(from)).length,
      trained: new Set(inCur.filter((b) => b.status === 'completed').map((b) => b.client_id)).size,
    },
    sessions: { completed, no_shows: noShows, cancelled: count(inCur, 'cancelled'), previous_completed: count(inPrev, 'completed') },
    attendance_rate: attendanceRate,
    retention: { rate: retentionRate, retained, of: prevClients.size },
    utilisation: { rate: utilisationRate, booked_hours: Math.round(heldMin / 6) / 10, available_hours: Math.round(availableMin / 6) / 10 },
    top_clients: [...perClient.values()].sort((a, b) => b.sessions - a.sessions).slice(0, 5),
  };
}

// =============================================================================
// Session summaries
// =============================================================================

/**
 * Writes (or returns the saved) summary for a client's session on a local date.
 * The summary is stored against that day's booking when there is one.
 */
export async function sessionSummary(trainer: any, client: any, day: string, opts: { regenerate?: boolean } = {}) {
  const zone = trainer.timezone;
  const { data: booking } = await db.from('bookings').select('id').eq('client_id', client.id).neq('status', 'cancelled')
    .gte('starts_at', DateTime.fromISO(day, { zone }).startOf('day').toUTC().toISO()!)
    .lte('starts_at', DateTime.fromISO(day, { zone }).endOf('day').toUTC().toISO()!).order('starts_at', { ascending: false }).limit(1);
  const bookingId: string | null = booking?.[0]?.id ?? null;

  if (bookingId && !opts.regenerate) {
    const { data: saved } = await db.from('session_summaries').select('summary').eq('booking_id', bookingId).maybeSingle();
    if (saved) return { text: saved.summary as string, bookingId };
  }
  const d = await periodData(trainer, client, day, day);
  const text = toWhatsApp(await completeText(
    'Write a short, encouraging post-session summary (max 120 words) addressed to the personal-training client. ' +
      'Use only the facts given; do not invent numbers. If no sets or notes were logged, keep it to two sentences about attending and what comes next.',
    JSON.stringify(d),
  ));
  if (bookingId) {
    await db.from('session_summaries').upsert(
      { trainer_id: trainer.id, booking_id: bookingId, client_id: client.id, summary: text, highlights: d as any },
      { onConflict: 'booking_id' },
    );
  }
  return { text, bookingId };
}

/**
 * After every completed session: write the summary and send it to the trainer, who can
 * forward it to the client with one reply. Each booking is handled once.
 */
export async function autoSessionSummaries() {
  const since = DateTime.now().minus({ days: 2 }).toUTC().toISO()!;
  const { data: done } = await db.from('bookings').select('id, trainer_id, client_id, starts_at')
    .eq('status', 'completed').gte('updated_at', since).gte('starts_at', DateTime.now().minus({ days: 7 }).toUTC().toISO()!).limit(50);
  if (!done?.length) return;
  const { data: have } = await db.from('session_summaries').select('booking_id').in('booking_id', done.map((b: any) => b.id));
  const skip = new Set((have ?? []).map((s: any) => s.booking_id));

  for (const b of (done as any[]).filter((b) => !skip.has(b.id)).slice(0, 5)) {
    // Claim the booking so a failure or a second server never sends it twice
    const claim = await db.from('reminders').insert({
      trainer_id: b.trainer_id, client_id: b.client_id, booking_id: b.id, type: 'custom', recipient: 'trainer',
      scheduled_for: new Date().toISOString(), status: 'sent', sent_at: new Date().toISOString(), dedupe_key: `session-summary:${b.id}`,
    });
    if (claim.error) continue;
    try {
      const trainer = must(await db.from('trainers').select('*').eq('id', b.trainer_id).single()) as any;
      const client = must(await db.from('clients').select('*').eq('id', b.client_id).single()) as any;
      const day = DateTime.fromISO(b.starts_at).setZone(trainer.timezone).toISODate()!;
      const { text } = await sessionSummary(trainer, client, day);
      if (!trainer.whatsapp_number) continue;
      const first = client.full_name.split(' ')[0];
      const msg = `📝 *Session summary – ${client.full_name}* (${fmtDate(b.starts_at, trainer.timezone)})\n\n${text}\n\n${
        client.phone ? `Reply "send ${first} the summary" to share it with them.` : `${first} has no WhatsApp number on file.`
      }`;
      const ids = await sendText(trainer.whatsapp_number, msg);
      await logOutbound(trainer.id, client.id, trainer.whatsapp_number, msg, ids);
      await rememberOutbound(trainer.whatsapp_number, { trainer, phone: trainer.whatsapp_number }, 'trainer', msg);
    } catch (e: any) {
      console.warn('session summary failed', b.id, e.message);
      await db.from('reminders').update({ status: 'failed', error: e.message }).eq('dedupe_key', `session-summary:${b.id}`);
    }
  }
}
