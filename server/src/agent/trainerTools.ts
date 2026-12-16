import { DateTime } from 'luxon';
import { db, must, ok } from '../clients.js';
import {
  availableSlots,
  clientBalance,
  createBooking,
  logOutbound,
  resolveClient,
  resolveExercise,
  signedUrl,
  SlotUnavailable,
  updateBookingStatus,
  cancelReminders,
  wakeVideoWorker,
} from '../services.js';
import { createPaymentLink } from '../stripe.js';
import { fmtDateTime, fmtMoney, parseLocal } from '../time.js';
import { sendDocument, sendTextOrTemplate } from '../whatsapp.js';
import { monthlyPdf, periodData, weeklySummaryText } from '../reports.js';
import { syncBooking } from '../google.js';
import { businessAnalytics, ensureInvoice, invoiceFilename, sessionSummary } from '../business.js';
import { startOnboarding } from './onboarding.js';
import { openByName, sendDirectory, sendMainMenu } from '../clientMenu.js';
import { completeJSON, completeText, schema, toWhatsApp, type Ctx, type Tool } from './runtime.js';

const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });
const int = (description: string) => ({ type: 'integer', description });
const bool = (description: string) => ({ type: 'boolean', description });
const CLIENT = str('Client name as the trainer said it, or client_id');

const T = (ctx: Ctx) => ctx.trainer;
const zone = (ctx: Ctx) => ctx.trainer.timezone as string;

function bookingView(b: any, tz: string) {
  return {
    booking_id: b.id,
    client: b.clients?.full_name,
    when: fmtDateTime(b.starts_at, tz),
    starts_at_local: DateTime.fromISO(b.starts_at).setZone(tz).toISO({ includeOffset: false, suppressMilliseconds: true }),
    minutes: Math.round((Date.parse(b.ends_at) - Date.parse(b.starts_at)) / 60000),
    status: b.status,
  };
}

export const trainerTools: Tool[] = [
  // ------------------------------------------------------------------ clients
  {
    name: 'find_clients',
    description: 'Search clients by (partial) name or by phone number (any part of the number, with or without +/spaces).',
    parameters: schema({ query: str('Name, part of a name, or phone number') }, ['query']),
    handler: async ({ query }, ctx) => {
      const digits = String(query).replace(/\D/g, '');
      if (digits.length >= 5) {
        const rows = must(await db.from('clients').select('id, full_name, phone, email, status').eq('trainer_id', T(ctx).id)
          .is('deleted_at', null).ilike('phone', `%${digits}%`).limit(10)) as any[];
        return rows.length ? rows.map((c) => ({ client_id: c.id, name: c.full_name, phone: c.phone, email: c.email, status: c.status })) : `No client with a phone number containing ${digits}.`;
      }
      return must(await db.rpc('find_client', { p_trainer_id: T(ctx).id, p_query: query }));
    },
  },
  {
    name: 'list_clients',
    description: 'List clients with their remaining sessions and latest payment status.',
    parameters: schema({ status: { type: 'string', enum: ['active', 'paused', 'archived', 'all'] } }),
    handler: async ({ status = 'active' }, ctx) => {
      let q = db.from('clients').select('id, full_name, status, phone').eq('trainer_id', T(ctx).id).is('deleted_at', null).order('full_name');
      if (status !== 'all') q = q.eq('status', status);
      const clients = must(await q) as any[];
      const [bal, pay] = await Promise.all([
        db.from('client_session_balance').select('client_id, sessions_remaining').eq('trainer_id', T(ctx).id),
        db.from('client_payment_status').select('client_id, status, amount, currency').eq('trainer_id', T(ctx).id),
      ]);
      const b = new Map((bal.data ?? []).map((r: any) => [r.client_id, r.sessions_remaining]));
      const p = new Map((pay.data ?? []).map((r: any) => [r.client_id, r]));
      return clients.map((c) => ({
        client_id: c.id,
        name: c.full_name,
        sessions_remaining: b.get(c.id) ?? 0,
        latest_payment: p.get(c.id) ? `${fmtMoney(p.get(c.id).amount, p.get(c.id).currency)} ${p.get(c.id).status}` : 'none',
      }));
    },
  },
  {
    name: 'create_client',
    description:
      'Create a new client folder, optionally with a session package and payment. Example: "Add Adam, paid 1,500 AED for 10 sessions".',
    parameters: schema(
      {
        full_name: str('Client full name'),
        phone: str('WhatsApp number in international format, e.g. +919876543210'),
        email: str('E-mail (enables the client portal)'),
        sessions: int('Sessions purchased'),
        amount: num('Amount paid or owed'),
        currency: str('ISO currency code, e.g. AED, GBP. Defaults to the trainer currency'),
        paid: bool('true if already paid, false if pending'),
        method: { type: 'string', enum: ['cash', 'bank_transfer', 'card', 'stripe_link', 'other'] },
        goals: str('Goals mentioned'),
        physical_limitations: str('Injuries or limitations mentioned'),
        confirm_duplicate: bool('true only if the trainer confirmed a second client with the same name'),
      },
      ['full_name'],
    ),
    handler: async (a, ctx) => {
      const existing = must(await db.rpc('find_client', { p_trainer_id: T(ctx).id, p_query: a.full_name })) as any[];
      const same = existing.find((e) => e.full_name.toLowerCase() === a.full_name.toLowerCase());
      if (same && !a.confirm_duplicate) {
        return { warning: `A client called ${same.full_name} already exists (client_id ${same.client_id}). Ask before creating a duplicate.` };
      }
      const r = must(
        await db.rpc('create_client_with_package', {
          p_trainer_id: T(ctx).id,
          p_full_name: a.full_name,
          p_phone: a.phone ?? null,
          p_sessions: a.sessions ?? null,
          p_price: a.amount ?? null,
          p_currency: a.currency?.toUpperCase() ?? null,
          p_paid: a.paid ?? true,
          p_method: a.method ?? null,
        }),
      ) as any;
      const patch: any = {};
      if (a.email) patch.email = a.email;
      if (a.physical_limitations) patch.physical_limitations = a.physical_limitations;
      if (Object.keys(patch).length) await db.from('clients').update(patch).eq('id', r.client_id);
      if (a.goals) await db.from('goals').insert({ trainer_id: T(ctx).id, client_id: r.client_id, title: a.goals });
      return { created: true, ...r, balance: await clientBalance(r.client_id) };
    },
  },
  {
    name: 'update_client',
    description: 'Update client profile fields (phone, email, status, experience, equipment, limitations, aliases).',
    parameters: schema(
      {
        client: CLIENT,
        full_name: str('New name'),
        phone: str('E.164 phone'),
        email: str('E-mail'),
        status: { type: 'string', enum: ['active', 'paused', 'archived'] },
        experience_level: { type: 'string', enum: ['beginner', 'intermediate', 'advanced'] },
        available_equipment: { type: 'array', items: { type: 'string' } },
        physical_limitations: str('Injuries/limitations'),
        aliases: { type: 'array', items: { type: 'string' }, description: 'Nicknames' },
        date_of_birth: str('YYYY-MM-DD'),
      },
      ['client'],
    ),
    handler: async ({ client, ...fields }, ctx) => {
      const c = await resolveClient(T(ctx).id, client);
      ok(await db.from('clients').update(fields).eq('id', c.id));
      return { updated: Object.keys(fields), client_id: c.id };
    },
  },
  {
    name: 'get_client_folder',
    description: 'Retrieve a client folder: profile, sessions, payments, upcoming bookings, recent videos/analyses, goals, notes, measurements.',
    parameters: schema({ client: CLIENT }, ['client']),
    handler: async ({ client }, ctx) => {
      const c = await resolveClient(T(ctx).id, client);
      const now = new Date().toISOString();
      const [payments, upcoming, past, analyses, goals, notes, meas, plans] = await Promise.all([
        db.from('payments').select('amount, currency, status, method, paid_at, created_at').eq('client_id', c.id).order('created_at', { ascending: false }).limit(5),
        db.from('bookings').select('*').eq('client_id', c.id).gte('starts_at', now).in('status', ['scheduled', 'confirmed']).order('starts_at').limit(5),
        db.from('bookings').select('*').eq('client_id', c.id).lt('starts_at', now).order('starts_at', { ascending: false }).limit(5),
        db.from('video_analyses').select('id, created_at, overall_score, detected_variation, coaching_feedback, quality_flags, reviewed_at, exercises:detected_exercise_id(name)').eq('client_id', c.id).order('created_at', { ascending: false }).limit(5),
        db.from('goals').select('title, status, target_date').eq('client_id', c.id),
        db.from('trainer_notes').select('body, created_at').eq('client_id', c.id).order('created_at', { ascending: false }).limit(8),
        db.from('body_measurements').select('*').eq('client_id', c.id).order('measured_on', { ascending: false }).limit(2),
        db.from('workout_plans').select('id, title, status, created_at').eq('client_id', c.id).order('created_at', { ascending: false }).limit(3),
      ]);
      const diets = await db.from('diet_plans').select('id, title, status, sent_at, created_at').eq('client_id', c.id).order('created_at', { ascending: false }).limit(3);
      return {
        client_id: c.id,
        profile: {
          name: c.full_name,
          phone: c.phone,
          email: c.email,
          status: c.status,
          experience: c.experience_level,
          limitations: c.physical_limitations,
          equipment: c.available_equipment,
          consent: Boolean(c.consent_given_at),
          client_since: c.created_at,
        },
        balance: await clientBalance(c.id),
        payments: payments.data,
        upcoming: (upcoming.data ?? []).map((b) => bookingView(b, zone(ctx))),
        recent_sessions: (past.data ?? []).map((b) => bookingView(b, zone(ctx))),
        recent_analyses: analyses.data,
        goals: goals.data,
        notes: notes.data,
        measurements: meas.data,
        workout_plans: plans.data,
        diet_plans: diets.error ? 'not available yet' : diets.data,
        note: 'Everything above belongs to this one client only. Use payment_history, get_progress or chat_history for the full records.',
      };
    },
  },

  {
    name: 'show_client_directory',
    description: 'Send the trainer the interactive WhatsApp client list (name, client ID, active/inactive, sessions left) to tap a client. Use for "show clients", "my clients", "client list".',
    parameters: schema({}),
    handler: async (_a, ctx) => {
      await sendDirectory(T(ctx), ctx.phone, {});
      ctx.interactiveSent = true;
      return { sent: true, note: 'The interactive client list was sent. Do not repeat it in text.' };
    },
  },
  {
    name: 'show_main_menu',
    description: 'Send the trainer the interactive main menu (clients, search, payments, sessions, workouts, diet, progress) with today\'s key numbers. Use for "menu", "what can you do", "help".',
    parameters: schema({}),
    handler: async (_a, ctx) => {
      await sendMainMenu(T(ctx), ctx.phone);
      ctx.interactiveSent = true;
      return { sent: true, note: 'The interactive main menu was sent. Do not repeat it in text.' };
    },
  },
  {
    name: 'open_client_profile',
    description: 'Send the trainer the interactive profile card of one client (details, sessions, payments, bookings, workouts, diet, videos, progress) with buttons for each record. Use for "open X", "show X profile", "view profile of X". If several clients match, the trainer is asked to choose.',
    parameters: schema({ client: CLIENT }, ['client']),
    handler: async ({ client }, ctx) => {
      const shown = await openByName(T(ctx), ctx.phone, client);
      ctx.interactiveSent = true;
      return { sent: true, shown, note: 'The profile card was sent interactively. Do not repeat it in text.' };
    },
  },
  {
    name: 'start_onboarding',
    description: "Send a client the WhatsApp onboarding: consent question, then goals, experience, injuries/limitations, equipment and contact details. Their answers fill the client folder and the trainer gets a summary.",
    parameters: schema({ client: CLIENT }, ['client']),
    handler: async ({ client }, ctx) => {
      const c = await resolveClient(T(ctx).id, client);
      await startOnboarding(T(ctx), c);
      return { sent: true, client: c.full_name, note: 'Onboarding message sent. You will get a summary when they finish.' };
    },
  },

  {
    name: 'payment_history',
    description: "A client's complete payment history: every payment (amount, currency, status, method, date, invoice number), totals paid and owed per currency, and their session packages.",
    parameters: schema({ client: CLIENT }, ['client']),
    handler: async ({ client }, ctx) => {
      const c = await resolveClient(T(ctx).id, client);
      const [p, k] = await Promise.all([
        db.from('payments').select('amount, currency, status, method, paid_at, due_on, created_at, notes, invoices(invoice_number)').eq('client_id', c.id).order('created_at', { ascending: false }),
        db.from('session_packages').select('name, sessions_total, sessions_used, sessions_remaining, price, currency, status, starts_on, expires_on').eq('client_id', c.id).order('created_at', { ascending: false }),
      ]);
      const payments = (p.data ?? []) as any[];
      const total = (status: string) => {
        const m = new Map<string, number>();
        for (const x of payments.filter((x) => x.status === status)) m.set(x.currency, (m.get(x.currency) ?? 0) + Number(x.amount));
        return [...m.entries()].map(([cur, v]) => fmtMoney(v, cur));
      };
      return {
        client: c.full_name,
        total_paid: total('paid'),
        total_pending: total('pending'),
        payments: payments.map((x) => ({
          amount: fmtMoney(x.amount, x.currency), status: x.status, method: x.method,
          date: (x.paid_at ?? x.created_at).slice(0, 10), due_on: x.due_on, invoice: x.invoices?.[0]?.invoice_number ?? null, notes: x.notes,
        })),
        packages: k.data,
        balance: await clientBalance(c.id),
      };
    },
  },
  {
    name: 'chat_history',
    description: "Recent WhatsApp messages between the assistant and one client (their own chat only).",
    parameters: schema({ client: CLIENT, limit: int('How many messages, default 20, max 60') }, ['client']),
    handler: async ({ client, limit }, ctx) => {
      const c = await resolveClient(T(ctx).id, client);
      const rows = must(await db.from('whatsapp_messages').select('direction, type, body, transcript, sent_at').eq('client_id', c.id)
        .order('sent_at', { ascending: false }).limit(Math.min(limit ?? 20, 60))) as any[];
      if (!rows.length) return `${c.full_name} has no WhatsApp messages yet.`;
      return {
        client: c.full_name,
        messages: rows.reverse().map((m) => ({
          when: fmtDateTime(m.sent_at, zone(ctx)),
          from: m.direction === 'inbound' ? c.full_name : 'assistant',
          text: (m.transcript ? `[voice] ${m.transcript}` : m.body ?? `[${m.type}]`).slice(0, 500),
        })),
      };
    },
  },
  {
    name: 'create_diet_plan',
    description: "Create a client's diet / nutrition plan as a draft. Either give the plan text the trainer dictated, or let the AI write it from the client's goals, body measurements, limitations and the trainer's instructions. Show it to the trainer; send only after approval (send_diet_plan).",
    parameters: schema({
      client: CLIENT,
      instructions: str('Trainer instructions, e.g. "1800 kcal, high protein, vegetarian, 4 meals"'),
      plan_text: str('The full plan, if the trainer dictated it word for word'),
      title: str('Short title'),
    }, ['client']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      let content = a.plan_text as string | undefined;
      if (!content) {
        const [goals, meas, notes] = await Promise.all([
          db.from('goals').select('title').eq('client_id', c.id).eq('status', 'active'),
          db.from('body_measurements').select('*').eq('client_id', c.id).order('measured_on', { ascending: false }).limit(1),
          db.from('trainer_notes').select('body').eq('client_id', c.id).order('created_at', { ascending: false }).limit(5),
        ]);
        content = toWhatsApp(await completeText(
          'You write practical daily nutrition plans for personal-training clients, for the trainer to review. ' +
            'Use only the facts given. Structure: a one-line target (calories/protein if the trainer gave them), then meals with simple foods and portions, then 3 short tips. ' +
            'WhatsApp formatting (*bold* headings, short lines). No medical claims; if a medical condition or allergy is mentioned, add "check with a doctor or dietitian".',
          JSON.stringify({
            client: c.full_name, goals: (goals.data ?? []).map((g: any) => g.title), latest_measurement: meas.data?.[0] ?? null,
            limitations: c.physical_limitations, experience: c.experience_level, trainer_notes: (notes.data ?? []).map((n: any) => n.body),
            trainer_instructions: a.instructions ?? null,
          }),
        ));
      }
      const res = await db.from('diet_plans').insert({
        trainer_id: T(ctx).id, client_id: c.id, title: a.title ?? `Nutrition plan – ${c.full_name}`, content, generated_by_ai: !a.plan_text,
      }).select('id').single();
      if (res.error) return { error: dietTableMissing(res.error) ?? res.error.message };
      return { diet_plan_id: res.data.id, status: 'draft', plan: content, next: 'Show the plan to the trainer and ask whether to send it.' };
    },
  },
  {
    name: 'send_diet_plan',
    description: "Send a client's diet plan to them on WhatsApp (latest draft unless diet_plan_id is given). Optionally replace the text first with the trainer's edits.",
    parameters: schema({ client: CLIENT, diet_plan_id: str('Specific plan id'), edited_text: str('Final text, if the trainer changed it') }, ['client']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      if (!c.phone) return { error: `${c.full_name} has no WhatsApp number on file.` };
      let q = db.from('diet_plans').select('*').eq('client_id', c.id).order('created_at', { ascending: false }).limit(1);
      if (a.diet_plan_id) q = db.from('diet_plans').select('*').eq('id', a.diet_plan_id).eq('trainer_id', T(ctx).id).limit(1);
      const r = await q;
      if (r.error) return { error: dietTableMissing(r.error) ?? r.error.message };
      const plan = (r.data ?? [])[0] as any;
      if (!plan) return { error: `${c.full_name} has no diet plan yet. Create one first.` };
      const text = a.edited_text ?? plan.content;
      await logOutbound(T(ctx).id, c.id, c.phone, text, await sendTextOrTemplate(c.phone, `*${plan.title}*\n\n${text}`));
      await db.from('diet_plans').update({ content: text, status: 'sent', sent_at: new Date().toISOString() }).eq('id', plan.id);
      return { sent: true, client: c.full_name };
    },
  },

  // ----------------------------------------------------------------- payments
  {
    name: 'record_payment',
    description: 'Record a payment (paid or pending). If sessions is given, a session package is added too.',
    parameters: schema(
      {
        client: CLIENT,
        amount: num('Amount'),
        currency: str('ISO currency, defaults to trainer currency'),
        status: { type: 'string', enum: ['paid', 'pending'] },
        method: { type: 'string', enum: ['cash', 'bank_transfer', 'card', 'stripe_link', 'other'] },
        sessions: int('Sessions this payment buys'),
        due_on: str('Due date YYYY-MM-DD for pending payments'),
        notes: str('Notes'),
      },
      ['client', 'amount'],
    ),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      const currency = (a.currency ?? T(ctx).default_currency).toUpperCase();
      const status = a.status ?? 'paid';
      let packageId: string | null = null;
      if (a.sessions) {
        packageId = must(
          await db.from('session_packages').insert({
            trainer_id: T(ctx).id, client_id: c.id, name: `${a.sessions}-session pack`,
            sessions_total: a.sessions, price: a.amount, currency,
          }).select('id').single(),
        ).id;
      }
      const p = must(
        await db.from('payments').insert({
          trainer_id: T(ctx).id, client_id: c.id, package_id: packageId, amount: a.amount, currency, status,
          method: a.method ?? null, due_on: a.due_on ?? null, notes: a.notes ?? null,
          paid_at: status === 'paid' ? new Date().toISOString() : null,
        }).select('id').single(),
      );
      return { payment_id: p.id, client: c.full_name, amount: fmtMoney(a.amount, currency), status, balance: await clientBalance(c.id) };
    },
  },
  {
    name: 'mark_payment_paid',
    description: "Mark a client's pending payment as paid (most recent pending one if payment_id not given).",
    parameters: schema({ client: CLIENT, payment_id: str('Specific payment id'), method: { type: 'string', enum: ['cash', 'bank_transfer', 'card', 'other'] } }, ['client']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      let q = db.from('payments').select('*').eq('client_id', c.id).eq('status', 'pending').order('created_at', { ascending: false }).limit(1);
      if (a.payment_id) q = db.from('payments').select('*').eq('id', a.payment_id).eq('trainer_id', T(ctx).id).limit(1);
      const p = (must(await q) as any[])[0];
      if (!p) return { error: `${c.full_name} has no pending payment.` };
      await db.from('payments').update({ status: 'paid', paid_at: new Date().toISOString(), method: a.method ?? p.method }).eq('id', p.id);
      if (p.package_id) await db.from('session_packages').update({ status: 'active' }).eq('id', p.package_id).eq('status', 'cancelled');
      await db.from('reminders').update({ status: 'cancelled' }).eq('payment_id', p.id).eq('status', 'pending');
      return { paid: fmtMoney(p.amount, p.currency), client: c.full_name };
    },
  },
  {
    name: 'create_payment_link',
    description: 'Create a Stripe card payment link for a client and optionally send it to them on WhatsApp.',
    parameters: schema(
      { client: CLIENT, amount: num('Amount'), currency: str('ISO currency'), description: str('What it is for'), sessions: int('Sessions it buys'), send_to_client: bool('Send the link to the client now') },
      ['client', 'amount'],
    ),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      const currency = (a.currency ?? T(ctx).default_currency).toUpperCase();
      const description = a.description ?? (a.sessions ? `${a.sessions} personal training sessions` : 'Personal training');
      const link = await createPaymentLink({ trainer: T(ctx), client: c, amount: a.amount, currency, description, sessions: a.sessions });
      let sent = false;
      if (a.send_to_client && c.phone && link.url) {
        const body = `Hi ${c.full_name.split(' ')[0]}, here is your payment link for ${description} (${fmtMoney(a.amount, currency)}):\n${link.url}`;
        const ids = await sendTextOrTemplate(c.phone, body);
        await logOutbound(T(ctx).id, c.id, c.phone, body, ids);
        sent = true;
      }
      return { ...link, sent_to_client: sent };
    },
  },
  {
    name: 'financial_overview',
    description: 'Monthly finances: received and outstanding per currency, paying clients, optional consolidated total, and per-client latest payment.',
    parameters: schema({ month: str('YYYY-MM, defaults to the current month') }),
    handler: async ({ month }, ctx) => {
      const m = month ?? DateTime.now().setZone(zone(ctx)).toFormat('yyyy-LL');
      const rows = must(await db.from('monthly_financials').select('*').eq('trainer_id', T(ctx).id).eq('month', `${m}-01`)) as any[];
      const outstanding = must(await db.from('payments').select('amount, currency, due_on, clients(full_name)').eq('trainer_id', T(ctx).id).eq('status', 'pending')) as any[];
      const latest = must(await db.from('client_payment_status').select('full_name, amount, currency, status').eq('trainer_id', T(ctx).id)) as any[];

      // Optional consolidation into the trainer's default currency
      const base = T(ctx).default_currency;
      const { data: fx } = await db.from('fx_rates').select('*').eq('quote_currency', base).order('rate_date', { ascending: false });
      const rate = (cur: string) => (cur === base ? 1 : fx?.find((r: any) => r.base_currency === cur)?.rate);
      let consolidated: number | null = 0;
      for (const r of rows) {
        const k = rate(r.currency);
        if (k === undefined) { consolidated = null; break; }
        consolidated += Number(r.received ?? 0) * Number(k);
      }
      const owed = new Map<string, number>();
      for (const p of outstanding) owed.set(p.currency, (owed.get(p.currency) ?? 0) + Number(p.amount));
      return {
        month: m,
        received_by_currency: rows.map((r) => ({ currency: r.currency, received: Number(r.received ?? 0), paying_clients: r.paying_clients })),
        consolidated_received: consolidated === null ? 'missing FX rate' : fmtMoney(consolidated, base),
        outstanding_total_by_currency: [...owed.entries()].map(([c, v]) => fmtMoney(v, c)),
        outstanding: outstanding.map((p) => ({ client: p.clients?.full_name, amount: fmtMoney(p.amount, p.currency), due_on: p.due_on })),
        clients_latest_payment: latest.map((l) => `${l.full_name}: ${fmtMoney(l.amount, l.currency)} ${l.status}`),
      };
    },
  },

  {
    name: 'send_invoice',
    description: "Issue (or re-send) the PDF invoice for a client's paid payment, the most recent one unless payment_id is given. Sent to the trainer, and to the client if asked.",
    parameters: schema({ client: CLIENT, payment_id: str('Specific payment id'), send_to_client: bool('Also send it to the client') }, ['client']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      let q = db.from('payments').select('id').eq('client_id', c.id).eq('status', 'paid').order('paid_at', { ascending: false }).limit(1);
      if (a.payment_id) q = db.from('payments').select('id').eq('id', a.payment_id).eq('trainer_id', T(ctx).id).limit(1);
      const p = (must(await q) as any[])[0];
      if (!p) return { error: `${c.full_name} has no paid payment to invoice.` };
      const inv = await ensureInvoice(T(ctx), p.id);
      const link = await signedUrl('invoices', inv.pdf_path, 3 * 24 * 3600);
      if (!link) return { error: 'Could not create a download link for the invoice.' };
      await sendDocument(ctx.phone, link, invoiceFilename(inv), `${inv.invoice_number} – ${c.full_name}`);
      let sentToClient = false;
      if (a.send_to_client && c.phone) {
        await sendDocument(c.phone, link, invoiceFilename(inv), `Your invoice ${inv.invoice_number}`);
        sentToClient = true;
      }
      return { invoice_number: inv.invoice_number, amount: fmtMoney(inv.amount, inv.currency), sent_to_trainer: true, sent_to_client: sentToClient };
    },
  },
  {
    name: 'business_analytics',
    description: 'Business performance for the last N days (default 30) vs the period before: revenue, paying clients, new clients, attendance, client retention, trainer utilisation and busiest clients.',
    parameters: schema({ days: int('Period length in days, e.g. 7, 30, 90') }),
    handler: async ({ days }, ctx) => businessAnalytics(T(ctx), Math.min(Math.max(days ?? 30, 1), 365)),
  },

  // ----------------------------------------------------------------- bookings
  {
    name: 'book_session',
    description:
      'Book a session. start_local is in the trainer timezone, e.g. 2026-12-14T17:00. For recurring sessions give weekly_days and weeks.',
    parameters: schema(
      {
        client: CLIENT,
        start_local: str('First session local date-time, ISO 2026-12-14T17:00'),
        minutes: int('Duration, default trainer session length'),
        location: str('Location'),
        weekly_days: { type: 'array', items: { type: 'string', enum: ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] }, description: 'For recurring: weekdays' },
        weeks: int('For recurring: number of weeks (default 4, max 26)'),
        force: bool('Book outside working hours (only after the trainer confirms)'),
      },
      ['client', 'start_local'],
    ),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      const first = parseLocal(a.start_local, zone(ctx));
      if (first < DateTime.now().minus({ minutes: 5 })) return { error: 'That time is in the past.' };

      if (!a.weekly_days?.length) {
        try {
          const b = await createBooking({ trainer: T(ctx), client: c, start: first, minutes: a.minutes, location: a.location, force: a.force });
          return { booked: bookingView({ ...b, clients: { full_name: c.full_name } }, zone(ctx)), reminder: c.phone ? 'client reminder scheduled' : 'client has no phone – no reminder', balance: await clientBalance(c.id) };
        } catch (e) {
          if (e instanceof SlotUnavailable) {
            const alt = await availableSlots(T(ctx), first.toISODate()!, a.minutes);
            return { error: e.message, free_slots_that_day: alt.slice(0, 8).map((s) => s.toFormat('h:mm a')) };
          }
          throw e;
        }
      }

      // Recurring series
      const weeks = Math.min(a.weeks ?? 4, 26);
      const dayIdx: Record<string, number> = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7 };
      const series = must(
        await db.from('booking_series').insert({
          trainer_id: T(ctx).id, client_id: c.id, rrule: `FREQ=WEEKLY;BYDAY=${a.weekly_days.join(',')};COUNT=${weeks * a.weekly_days.length}`,
          start_time: first.toFormat('HH:mm'), duration_minutes: a.minutes ?? T(ctx).default_session_minutes, starts_on: first.toISODate(),
          ends_on: first.plus({ weeks }).toISODate(),
        }).select('id').single(),
      );
      const booked: string[] = [];
      const skipped: string[] = [];
      const weekStart = first.startOf('week');
      for (let w = 0; w < weeks; w++) {
        for (const d of a.weekly_days) {
          const s = weekStart.plus({ weeks: w }).set({ weekday: dayIdx[d] as any, hour: first.hour, minute: first.minute });
          if (s < first) continue;
          try {
            await createBooking({ trainer: T(ctx), client: c, start: s, minutes: a.minutes, seriesId: series.id, location: a.location, force: a.force });
            booked.push(s.toFormat('ccc d LLL h:mm a'));
          } catch (e: any) {
            skipped.push(`${s.toFormat('ccc d LLL h:mm a')} (${e.message})`);
          }
        }
      }
      return { series_id: series.id, booked_count: booked.length, booked, skipped, balance: await clientBalance(c.id) };
    },
  },
  {
    name: 'get_schedule',
    description: 'List bookings between two local dates (inclusive). Defaults to today.',
    parameters: schema({ from_date: str('YYYY-MM-DD'), to_date: str('YYYY-MM-DD'), client: str('Optional client filter') }),
    handler: async (a, ctx) => {
      const tz = zone(ctx);
      const from = DateTime.fromISO(a.from_date ?? DateTime.now().setZone(tz).toISODate()!, { zone: tz }).startOf('day');
      const to = DateTime.fromISO(a.to_date ?? from.toISODate()!, { zone: tz }).endOf('day');
      let q = db.from('bookings').select('*, clients(full_name)').eq('trainer_id', T(ctx).id)
        .gte('starts_at', from.toUTC().toISO()!).lte('starts_at', to.toUTC().toISO()!).order('starts_at');
      if (a.client) q = q.eq('client_id', (await resolveClient(T(ctx).id, a.client)).id);
      return (must(await q) as any[]).map((b) => bookingView(b, tz));
    },
  },
  {
    name: 'free_slots',
    description: 'Find free slots on a given local date.',
    parameters: schema({ date: str('YYYY-MM-DD'), minutes: int('Session length') }, ['date']),
    handler: async ({ date, minutes }, ctx) => (await availableSlots(T(ctx), date, minutes)).map((s) => s.toFormat('h:mm a')),
  },
  {
    name: 'cancel_booking',
    description: "Cancel a booking. Give booking_id, or client + the session's local date-time.",
    parameters: schema({ booking_id: str('Booking id'), client: str('Client'), start_local: str('Session local date-time'), reason: str('Reason'), notify_client: bool('Tell the client on WhatsApp') }),
    handler: async (a, ctx) => {
      const b = await findBooking(ctx, a);
      const updated = await updateBookingStatus(T(ctx), b.id, 'cancelled', { cancelled_reason: a.reason ?? null });
      if (a.notify_client && updated.clients?.phone) {
        const body = `Hi ${updated.clients.full_name.split(' ')[0]}, your session on ${fmtDateTime(b.starts_at, zone(ctx))} has been cancelled.${a.reason ? ` (${a.reason})` : ''}`;
        await logOutbound(T(ctx).id, b.client_id, updated.clients.phone, body, await sendTextOrTemplate(updated.clients.phone, body));
      }
      return { cancelled: bookingView(updated, zone(ctx)) };
    },
  },
  {
    name: 'reschedule_booking',
    description: 'Move a booking to a new local date-time.',
    parameters: schema({ booking_id: str('Booking id'), client: str('Client'), start_local: str('Current session local date-time'), new_start_local: str('New local date-time'), force: bool('Allow outside working hours'), notify_client: bool('Tell the client') }, ['new_start_local']),
    handler: async (a, ctx) => {
      const b = await findBooking(ctx, a);
      const c = must(await db.from('clients').select('*').eq('id', b.client_id).single());
      const minutes = Math.round((Date.parse(b.ends_at) - Date.parse(b.starts_at)) / 60000);
      // Cancel first so the old slot doesn't block an overlapping new time; restore if booking fails.
      await db.from('bookings').update({ status: 'cancelled', cancelled_reason: 'rescheduled' }).eq('id', b.id);
      await cancelReminders(b.id);
      try {
        const nb = await createBooking({ trainer: T(ctx), client: c, start: parseLocal(a.new_start_local, zone(ctx)), minutes, force: a.force });
        await db.from('bookings').update({ rescheduled_from: b.id }).eq('id', nb.id);
        if (b.google_event_id) await syncBooking(T(ctx), { ...b, status: 'cancelled' }, c.full_name);
        if (a.notify_client && c.phone) {
          const body = `Hi ${c.full_name.split(' ')[0]}, your session has moved to ${fmtDateTime(nb.starts_at, zone(ctx))}.`;
          await logOutbound(T(ctx).id, c.id, c.phone, body, await sendTextOrTemplate(c.phone, body));
        }
        return { moved_to: fmtDateTime(nb.starts_at, zone(ctx)), booking_id: nb.id };
      } catch (e: any) {
        await db.from('bookings').update({ status: b.status, cancelled_reason: null }).eq('id', b.id);
        return { error: e.message };
      }
    },
  },
  {
    name: 'mark_attendance',
    description: 'Mark a session completed (deducts one session from the package) or no-show. Defaults to the client\'s most recent past session.',
    parameters: schema({ client: CLIENT, booking_id: str('Booking id'), start_local: str('Session local date-time'), attended: bool('true = completed, false = no-show') }, ['attended']),
    handler: async (a, ctx) => {
      let b: any;
      if (a.booking_id || a.start_local) b = await findBooking(ctx, a);
      else {
        const c = await resolveClient(T(ctx).id, a.client);
        b = (must(await db.from('bookings').select('*').eq('client_id', c.id).in('status', ['scheduled', 'confirmed'])
          .lte('starts_at', DateTime.now().plus({ hours: 2 }).toUTC().toISO()!).order('starts_at', { ascending: false }).limit(1)) as any[])[0];
        if (!b) return { error: `No open session found for ${c.full_name}. Book one first or give the date.` };
      }
      const updated = await updateBookingStatus(T(ctx), b.id, a.attended ? 'completed' : 'no_show');
      const balance = await clientBalance(b.client_id);
      return {
        session: bookingView(updated, zone(ctx)),
        sessions_remaining: balance.sessions_remaining,
        note: a.attended && !updated.package_id ? 'No active package – this session is unpaid.' : undefined,
      };
    },
  },
  {
    name: 'set_working_hours',
    description: 'Replace working hours for given weekdays. Use empty hours to mark a day off.',
    parameters: schema({
      days: { type: 'array', items: { type: 'string', enum: ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] } },
      hours: { type: 'array', items: schema({ start: str('HH:MM'), end: str('HH:MM') }, ['start', 'end']) },
    }, ['days', 'hours']),
    handler: async ({ days, hours }, ctx) => {
      const idx: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
      for (const d of days) {
        await db.from('availability_rules').delete().eq('trainer_id', T(ctx).id).eq('weekday', idx[d]);
        if (hours.length) {
          ok(await db.from('availability_rules').insert(hours.map((h: any) => ({ trainer_id: T(ctx).id, weekday: idx[d], start_time: h.start, end_time: h.end }))));
        }
      }
      return { updated: days, hours };
    },
  },
  {
    name: 'block_time',
    description: 'Block time off (holiday, appointment) between two local date-times.',
    parameters: schema({ start_local: str('Local start'), end_local: str('Local end'), reason: str('Reason') }, ['start_local', 'end_local']),
    handler: async (a, ctx) => {
      const s = parseLocal(a.start_local, zone(ctx));
      const e = parseLocal(a.end_local, zone(ctx));
      ok(await db.from('availability_exceptions').insert({ trainer_id: T(ctx).id, starts_at: s.toUTC().toISO(), ends_at: e.toUTC().toISO(), is_available: false, reason: a.reason ?? null }));
      const clashes = must(await db.from('bookings').select('*, clients(full_name)').eq('trainer_id', T(ctx).id).in('status', ['scheduled', 'confirmed'])
        .lt('starts_at', e.toUTC().toISO()!).gt('ends_at', s.toUTC().toISO()!)) as any[];
      return { blocked: `${s.toFormat('ccc d LLL HH:mm')} – ${e.toFormat('ccc d LLL HH:mm')}`, existing_bookings_inside: clashes.map((b) => bookingView(b, zone(ctx))) };
    },
  },

  // -------------------------------------------------------- training records
  {
    name: 'log_sets',
    description: 'Log exercise performance (sets, reps, weight). Example: "Adam squatted 3x8 at 65kg".',
    parameters: schema({
      client: CLIENT,
      exercise: str('Exercise name'),
      sets: { type: 'array', items: schema({ reps: int('Reps'), weight_kg: num('Weight in kg (convert lb ×0.4536)'), rpe: num('RPE 1-10') }, ['reps']) },
      date: str('YYYY-MM-DD, default today'),
    }, ['client', 'exercise', 'sets']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      const ex = await resolveExercise(T(ctx).id, a.exercise);
      const day = a.date ?? DateTime.now().setZone(zone(ctx)).toISODate();
      const before = (must(await db.from('personal_records').select('*').eq('client_id', c.id).eq('exercise_id', ex.id)) as any[])[0];
      const { data: booking } = await db.from('bookings').select('id').eq('client_id', c.id)
        .gte('starts_at', DateTime.fromISO(day, { zone: zone(ctx) }).startOf('day').toUTC().toISO()!)
        .lte('starts_at', DateTime.fromISO(day, { zone: zone(ctx) }).endOf('day').toUTC().toISO()!).limit(1);
      ok(await db.from('exercise_sets').insert(a.sets.map((s: any, i: number) => ({
        trainer_id: T(ctx).id, client_id: c.id, exercise_id: ex.id, performed_on: day, set_number: i + 1,
        reps: s.reps, weight_kg: s.weight_kg ?? null, rpe: s.rpe ?? null, booking_id: booking?.[0]?.id ?? null,
      }))));
      const top = Math.max(...a.sets.map((s: any) => s.weight_kg ?? 0));
      const pr = top > 0 && (!before || top > Number(before.weight_kg));
      return { logged: `${ex.name}: ${a.sets.map((s: any) => `${s.reps}×${s.weight_kg ?? 'BW'}`).join(', ')}`, new_personal_record: pr ? `${top} kg (previous ${before?.weight_kg ?? 'none'})` : false };
    },
  },
  {
    name: 'add_note',
    description: 'Save a trainer observation/note to the client folder. For voice notes, pass the structured content as note and the voice media_ref.',
    parameters: schema({ client: CLIENT, note: str('The note'), voice_media_ref: str('media_ref of the voice note, if the note came from one'), visible_to_client: bool('Show in client portal') }, ['client', 'note']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      let voicePath: string | null = null;
      if (a.voice_media_ref) {
        const from = String(a.voice_media_ref).replace(/^voice-notes:/, '');
        if (from.startsWith(`${T(ctx).id}/_inbox/`)) {
          voicePath = `${T(ctx).id}/${c.id}/voice/${from.split('/').pop()}`;
          if ((await db.storage.from('voice-notes').move(from, voicePath)).error) voicePath = null;
        }
      }
      ok(await db.from('trainer_notes').insert({ trainer_id: T(ctx).id, client_id: c.id, body: a.note, source: voicePath ? 'voice' : 'text', voice_path: voicePath, visible_to_client: a.visible_to_client ?? false }));
      return { saved: true, client: c.full_name };
    },
  },
  {
    name: 'add_measurement',
    description: 'Record body measurements: weight, body fat and any others, e.g. height_cm, waist_cm.',
    parameters: schema({
      client: CLIENT, weight_kg: num('Body weight kg'), body_fat_pct: num('Body fat %'),
      measurements: { type: 'object', additionalProperties: { type: 'number' }, description: 'e.g. {"height_cm": 178, "waist_cm": 82}' },
      date: str('YYYY-MM-DD'),
    }, ['client']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      ok(await db.from('body_measurements').insert({ trainer_id: T(ctx).id, client_id: c.id, weight_kg: a.weight_kg ?? null, body_fat_pct: a.body_fat_pct ?? null, measurements: a.measurements ?? {}, measured_on: a.date ?? DateTime.now().setZone(zone(ctx)).toISODate() }));
      return { saved: true };
    },
  },
  {
    name: 'set_goal',
    description: 'Create a goal, or mark an existing goal achieved/abandoned.',
    parameters: schema({ client: CLIENT, title: str('Goal text, e.g. "Squat 100 kg"'), target_date: str('YYYY-MM-DD'), status: { type: 'string', enum: ['active', 'achieved', 'abandoned'] }, exercise: str('Related exercise'), target_value: num('Target number'), target_unit: str('kg, reps, cm...') }, ['client', 'title']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      const existing = (must(await db.from('goals').select('*').eq('client_id', c.id).ilike('title', `%${a.title}%`).limit(1)) as any[])[0];
      if (existing && a.status) {
        await db.from('goals').update({ status: a.status, achieved_at: a.status === 'achieved' ? new Date().toISOString() : null }).eq('id', existing.id);
        return { updated: existing.title, status: a.status };
      }
      const ex = a.exercise ? await resolveExercise(T(ctx).id, a.exercise) : null;
      ok(await db.from('goals').insert({ trainer_id: T(ctx).id, client_id: c.id, title: a.title, target_date: a.target_date ?? null, exercise_id: ex?.id ?? null, target_value: a.target_value ?? null, target_unit: a.target_unit ?? null }));
      return { created: a.title };
    },
  },
  {
    name: 'get_progress',
    description: 'Progress for a client: weights per session, personal records, technique scores and relevant videos. E.g. "Adam\'s squat progress over 3 months".',
    parameters: schema({ client: CLIENT, exercise: str('Exercise (omit for all)'), months: int('Look-back months, default 3') }, ['client']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      const since = DateTime.now().minus({ months: a.months ?? 3 }).toISODate()!;
      const ex = a.exercise ? await resolveExercise(T(ctx).id, a.exercise, false) : null;
      if (a.exercise && !ex) return { error: `No records for "${a.exercise}".` };
      let p = db.from('exercise_progress').select('*').eq('client_id', c.id).gte('performed_on', since).order('performed_on');
      let f = db.from('form_score_history').select('*').eq('client_id', c.id).gte('created_at', since).order('created_at');
      let pr = db.from('personal_records').select('*').eq('client_id', c.id);
      let v = db.from('videos').select('id, storage_path, created_at, exercise_id').eq('client_id', c.id).gte('created_at', since).order('created_at', { ascending: false }).limit(3);
      if (ex) { p = p.eq('exercise_id', ex.id); f = f.eq('exercise_id', ex.id); pr = pr.eq('exercise_id', ex.id); v = v.eq('exercise_id', ex.id); }
      const [prog, forms, prs, vids, exs] = await Promise.all([p, f, pr, v, db.from('exercises').select('id,name')]);
      const name = new Map((exs.data ?? []).map((e: any) => [e.id, e.name]));
      const series = (prog.data ?? []).map((r: any) => ({ exercise: name.get(r.exercise_id), date: r.performed_on, top_kg: Number(r.top_weight_kg), est_1rm: r.est_1rm_kg ? Math.round(r.est_1rm_kg) : null }));
      const scores = (forms.data ?? []).map((r: any) => ({ exercise: name.get(r.exercise_id), date: r.created_at.slice(0, 10), score: Number(r.overall_score), reviewed: r.reviewed }));
      return {
        client: c.full_name,
        since,
        weight_history: series,
        personal_records: (prs.data ?? []).map((r: any) => ({ exercise: name.get(r.exercise_id), kg: Number(r.weight_kg), reps: r.reps, on: r.performed_on })),
        technique_scores: scores,
        technique_change: scores.length > 1 ? `${scores[0].score} → ${scores[scores.length - 1].score}` : null,
        videos: await Promise.all((vids.data ?? []).map(async (x: any) => ({ date: x.created_at.slice(0, 10), link: await signedUrl('client-videos', x.storage_path, 3 * 24 * 3600) }))),
        dashboard: `${process.env.DASHBOARD_URL ?? ''}/clients/${c.id}?tab=progress`,
      };
    },
  },

  // ---------------------------------------------------------- media / videos
  {
    name: 'file_media',
    description:
      'File a video, image or voice note the trainer sent (media_ref appears in the message) into a client folder. Videos are queued for AI form analysis.',
    parameters: schema({
      media_ref: str('The media_ref from the message'),
      client: CLIENT,
      exercise: str('Exercise the trainer mentioned, if any'),
      caption: str('Caption for photos'),
    }, ['media_ref', 'client']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      const [bucket, ...rest] = String(a.media_ref).split(':');
      const from = rest.join(':');
      if (!from.startsWith(`${T(ctx).id}/_inbox/`)) return { error: 'Unknown media_ref.' };
      if (bucket === 'voice-notes') return { error: 'Voice notes are filed with add_note (voice_media_ref).' };
      const file = from.split('/').pop()!;
      const id = crypto.randomUUID();
      const ext = file.includes('.') ? file.slice(file.lastIndexOf('.')) : '';
      const sub = bucket === 'client-videos' ? 'videos' : bucket === 'client-images' ? 'photos' : 'voice';
      const to = `${T(ctx).id}/${c.id}/${sub}/${id}${ext}`;
      must(await db.storage.from(bucket).move(from, to), 'storage');

      if (bucket === 'client-videos') {
        const ex = a.exercise ? await resolveExercise(T(ctx).id, a.exercise, false) : null;
        ok(await db.from('videos').insert({ id, trainer_id: T(ctx).id, client_id: c.id, storage_path: to, exercise_hint: a.exercise ?? null, exercise_id: ex?.id ?? null, status: 'uploaded', source: 'trainer_whatsapp' }));
        void wakeVideoWorker();
        return { queued_for_analysis: true, client: c.full_name, note: 'Tell the trainer the analysis will arrive in a minute or two.' };
      }
      if (bucket === 'client-images') {
        ok(await db.from('client_photos').insert({ id, trainer_id: T(ctx).id, client_id: c.id, storage_path: to, caption: a.caption ?? null }));
        return { saved_photo: true, client: c.full_name };
      }
      return { error: 'Unsupported media.' };
    },
  },
  {
    name: 'review_analysis',
    description: "Correct or approve an AI video analysis (latest for the client if analysis_id not given). Trainer corrections override AI values everywhere.",
    parameters: schema({
      client: CLIENT, analysis_id: str('Analysis id'), exercise: str('Correct exercise'), rep_count: int('Correct reps'),
      overall_score: num('Corrected score 0-100'), feedback: str('Corrected feedback'), share_with_client: bool('Make visible in client portal and send the feedback to the client'),
    }, ['client']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      let q = db.from('video_analyses').select('*').eq('client_id', c.id).order('created_at', { ascending: false }).limit(1);
      if (a.analysis_id) q = db.from('video_analyses').select('*').eq('id', a.analysis_id).eq('trainer_id', T(ctx).id).limit(1);
      const an = (must(await q) as any[])[0];
      if (!an) return { error: 'No analysis found.' };
      const overrides: any = { ...(an.trainer_overrides ?? {}) };
      if (a.exercise) {
        const ex = await resolveExercise(T(ctx).id, a.exercise);
        overrides.exercise_id = ex.id;
        overrides.exercise = ex.name;
        await db.from('videos').update({ exercise_id: ex.id }).eq('id', an.video_id);
      }
      if (a.rep_count !== undefined) overrides.rep_count = a.rep_count;
      if (a.overall_score !== undefined) overrides.overall_score = a.overall_score;
      if (a.feedback) overrides.coaching_feedback = a.feedback;
      await db.from('video_analyses').update({
        trainer_overrides: overrides, reviewed_at: new Date().toISOString(), reviewed_by: T(ctx).id,
        visible_to_client: a.share_with_client ?? an.visible_to_client,
      }).eq('id', an.id);
      await db.from('videos').update({ status: 'analysed' }).eq('id', an.video_id);
      if (a.share_with_client && c.phone) {
        const body = `Hi ${c.full_name.split(' ')[0]}, feedback on your latest video:\n${overrides.coaching_feedback ?? an.coaching_feedback}`;
        await logOutbound(T(ctx).id, c.id, c.phone, body, await sendTextOrTemplate(c.phone, body));
      }
      return { reviewed: an.id, overrides };
    },
  },

  // ---------------------------------------------------------- workout plans
  {
    name: 'generate_workout_plan',
    description: 'Draft a personalised workout plan from the client folder. Saved as a draft for the trainer to approve.',
    parameters: schema({ client: CLIENT, goal: str('Goal focus'), days_per_week: int('Training days per week'), weeks: int('Plan length in weeks'), extra_instructions: str('Anything else the trainer asked for') }, ['client']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      const [goals, prs, notes, exs] = await Promise.all([
        db.from('goals').select('title').eq('client_id', c.id).eq('status', 'active'),
        db.from('personal_records').select('weight_kg, reps, exercise_id').eq('client_id', c.id),
        db.from('trainer_notes').select('body').eq('client_id', c.id).order('created_at', { ascending: false }).limit(10),
        db.from('exercises').select('id, name').or(`trainer_id.is.null,trainer_id.eq.${T(ctx).id}`),
      ]);
      const exName = new Map((exs.data ?? []).map((e: any) => [e.id, e.name]));
      const inputs = {
        goal: a.goal ?? (goals.data ?? []).map((g: any) => g.title).join('; ') ?? 'general fitness',
        experience: c.experience_level ?? 'unknown',
        equipment: c.available_equipment?.length ? c.available_equipment : ['full commercial gym'],
        limitations: c.physical_limitations ?? 'none disclosed',
        personal_records: (prs.data ?? []).map((p: any) => `${exName.get(p.exercise_id)} ${p.weight_kg}kg×${p.reps}`),
        trainer_notes: (notes.data ?? []).map((n: any) => n.body),
        days_per_week: a.days_per_week ?? 3,
        weeks: a.weeks ?? 4,
        extra: a.extra_instructions ?? null,
      };
      const plan = await completeJSON<any>(
        'You are an experienced strength & conditioning coach drafting a plan for a personal trainer to review. ' +
          'Respect every disclosed limitation: avoid or modify aggravating movements and say so in notes. ' +
          'Base starting loads on the personal records (about 70-80% of best for working sets) or leave target_weight_kg null when unknown. ' +
          'Return JSON: {"title":string,"goal":string,"notes":string,"days":[{"day_label":string,"exercises":[{"name":string,"sets":int,"reps":string,"target_weight_kg":number|null,"rest_seconds":int,"notes":string}]}]}',
        JSON.stringify(inputs),
      );
      const start = DateTime.now().setZone(zone(ctx));
      const row = must(await db.from('workout_plans').insert({
        trainer_id: T(ctx).id, client_id: c.id, title: plan.title ?? `${c.full_name} plan`, goal: plan.goal ?? inputs.goal,
        status: 'draft', generation_inputs: { ...inputs, coach_notes: plan.notes }, starts_on: start.toISODate(), ends_on: start.plus({ weeks: inputs.weeks }).toISODate(),
      }).select('id').single());
      const items: any[] = [];
      for (const day of plan.days ?? []) {
        let pos = 0;
        for (const e of day.exercises ?? []) {
          const ex = await resolveExercise(T(ctx).id, e.name);
          items.push({ trainer_id: T(ctx).id, plan_id: row.id, day_label: day.day_label, position: pos++, exercise_id: ex.id, sets: e.sets ?? null, reps: String(e.reps ?? ''), target_weight_kg: e.target_weight_kg ?? null, rest_seconds: e.rest_seconds ?? null, notes: e.notes ?? null });
        }
      }
      if (items.length) ok(await db.from('workout_plan_items').insert(items));
      return { plan_id: row.id, status: 'draft', preview: formatPlan(plan), instruction: 'Show the preview and ask the trainer to approve, edit or send.' };
    },
  },
  {
    name: 'edit_workout_plan',
    description: 'Apply the trainer\'s requested changes to a draft plan (natural-language instruction).',
    parameters: schema({ plan_id: str('Plan id'), instruction: str('What to change') }, ['plan_id', 'instruction']),
    handler: async ({ plan_id, instruction }, ctx) => {
      const current = await loadPlan(T(ctx).id, plan_id);
      const updated = await completeJSON<any>(
        'Edit this workout plan exactly as instructed and return the full plan in the same JSON shape.',
        JSON.stringify({ plan: current, instruction }),
      );
      await db.from('workout_plan_items').delete().eq('plan_id', plan_id);
      const items: any[] = [];
      for (const day of updated.days ?? []) {
        let pos = 0;
        for (const e of day.exercises ?? []) {
          const ex = await resolveExercise(T(ctx).id, e.name);
          items.push({ trainer_id: T(ctx).id, plan_id, day_label: day.day_label, position: pos++, exercise_id: ex.id, sets: e.sets ?? null, reps: String(e.reps ?? ''), target_weight_kg: e.target_weight_kg ?? null, rest_seconds: e.rest_seconds ?? null, notes: e.notes ?? null });
        }
      }
      if (items.length) ok(await db.from('workout_plan_items').insert(items));
      await db.from('workout_plans').update({ title: updated.title ?? current.title, status: 'draft' }).eq('id', plan_id);
      return { plan_id, preview: formatPlan(updated) };
    },
  },
  {
    name: 'approve_and_send_plan',
    description: 'Approve a plan and (optionally) send it to the client on WhatsApp. Only after the trainer approves.',
    parameters: schema({ plan_id: str('Plan id'), send: bool('Send to client, default true') }, ['plan_id']),
    handler: async ({ plan_id, send = true }, ctx) => {
      const plan = await loadPlan(T(ctx).id, plan_id);
      const now = new Date().toISOString();
      await db.from('workout_plans').update({ status: send ? 'sent' : 'approved', approved_at: now, sent_at: send ? now : null }).eq('id', plan_id);
      if (!send) return { approved: true };
      const c = must(await db.from('clients').select('*').eq('id', plan.client_id).single());
      if (!c.phone) return { approved: true, sent: false, reason: 'Client has no WhatsApp number.' };
      const body = `Hi ${c.full_name.split(' ')[0]}! Your new plan from ${T(ctx).full_name}:\n\n${formatPlan(plan)}`;
      await logOutbound(T(ctx).id, c.id, c.phone, body, await sendTextOrTemplate(c.phone, body));
      return { approved: true, sent: true };
    },
  },

  // --------------------------------------------------- summaries & reports
  {
    name: 'session_summary',
    description:
      "A client's post-session summary (today by default), from logged sets, notes and video analyses. Summaries are written automatically after each completed session; this returns the saved one unless regenerate is true. Optionally send it to the client.",
    parameters: schema({ client: CLIENT, date: str('YYYY-MM-DD'), send_to_client: bool('Send it to the client'), regenerate: bool('Write it again from the latest data') }, ['client']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      const day = a.date ?? DateTime.now().setZone(zone(ctx)).toISODate()!;
      const { text, bookingId } = await sessionSummary(T(ctx), c, day, { regenerate: a.regenerate });
      if (a.send_to_client) {
        if (!c.phone) return { summary: text, sent: false, error: `${c.full_name} has no WhatsApp number on file.` };
        await logOutbound(T(ctx).id, c.id, c.phone, text, await sendTextOrTemplate(c.phone, text));
        if (bookingId) await db.from('session_summaries').update({ sent_to_client_at: new Date().toISOString() }).eq('booking_id', bookingId);
      }
      return { summary: text, sent: Boolean(a.send_to_client && c.phone) };
    },
  },
  {
    name: 'weekly_report',
    description: 'Weekly progress summary for one client or all active clients (last 7 days).',
    parameters: schema({ client: str('Client (omit for all)') }),
    handler: async (a, ctx) => {
      const to = DateTime.now().setZone(zone(ctx));
      const from = to.minus({ days: 6 });
      const clients = a.client ? [await resolveClient(T(ctx).id, a.client)] : (must(await db.from('clients').select('*').eq('trainer_id', T(ctx).id).eq('status', 'active').is('deleted_at', null)) as any[]);
      const out: string[] = [];
      for (const c of clients) {
        const d = await periodData(T(ctx), c, from.toISODate()!, to.toISODate()!);
        if (!d.sessions.booked && !d.exerciseProgress.length) continue;
        out.push(weeklySummaryText(d));
      }
      return out.length ? out.join('\n\n') : 'No activity in the last 7 days.';
    },
  },
  {
    name: 'monthly_pdf_report',
    description: 'Generate a branded monthly PDF progress report for a client and send it to the trainer (and optionally the client).',
    parameters: schema({ client: CLIENT, month: str('YYYY-MM, default last month'), send_to_client: bool('Also send to the client') }, ['client']),
    handler: async (a, ctx) => {
      const c = await resolveClient(T(ctx).id, a.client);
      const month = a.month ?? DateTime.now().setZone(zone(ctx)).minus({ months: 1 }).toFormat('yyyy-LL');
      const r = await monthlyPdf(T(ctx), c, month);
      const link = await signedUrl('reports', r.path, 3 * 24 * 3600);
      if (link) {
        await sendDocument(ctx.phone, link, r.filename, `${c.full_name} – ${month}`);
        if (a.send_to_client && c.phone) await sendDocument(c.phone, link, r.filename, `Your progress report for ${month}`).catch(() => {});
        await db.from('reports').update({ sent_at: new Date().toISOString() }).eq('id', r.report_id);
      }
      return { report_id: r.report_id, sent: Boolean(link) };
    },
  },

  // ----------------------------------------------------- search & messaging
  {
    name: 'search',
    description: 'Global search across clients, notes, payments and videos.',
    parameters: schema({ query: str('Search text') }, ['query']),
    handler: async ({ query }, ctx) => {
      const id = T(ctx).id;
      const [clients, notes, payments, videos] = await Promise.all([
        db.rpc('find_client', { p_trainer_id: id, p_query: query }),
        db.from('trainer_notes').select('body, created_at, clients(full_name)').eq('trainer_id', id).textSearch('body', query, { type: 'websearch', config: 'english' }).limit(10),
        db.from('payments').select('amount, currency, status, created_at, notes, clients!inner(full_name)').eq('trainer_id', id).ilike('clients.full_name', `%${query}%`).limit(10),
        db.from('videos').select('id, created_at, exercise_hint, clients(full_name), exercises(name)').eq('trainer_id', id).or(`exercise_hint.ilike.%${query.replace(/[,()]/g, ' ')}%`).limit(10),
      ]);
      return { clients: clients.data, notes: notes.data, payments: payments.data, videos: videos.data };
    },
  },
  {
    name: 'message_client',
    description: 'Send a WhatsApp message to a client on the trainer\'s behalf. Confirm wording with the trainer first unless they dictated it.',
    parameters: schema({ client: CLIENT, text: str('Message text') }, ['client', 'text']),
    handler: async ({ client, text }, ctx) => {
      const c = await resolveClient(T(ctx).id, client);
      if (!c.phone) return { error: `${c.full_name} has no WhatsApp number on file.` };
      await logOutbound(T(ctx).id, c.id, c.phone, text, await sendTextOrTemplate(c.phone, text));
      return { sent: true };
    },
  },
];

// ---------------------------------------------------------------------------

async function findBooking(ctx: Ctx, a: { booking_id?: string; client?: string; start_local?: string }) {
  if (a.booking_id) {
    return must(await db.from('bookings').select('*').eq('id', a.booking_id).eq('trainer_id', T(ctx).id).single());
  }
  if (!a.client) throw new Error('Give booking_id or the client name.');
  const c = await resolveClient(T(ctx).id, a.client);
  let q = db.from('bookings').select('*').eq('client_id', c.id).in('status', ['scheduled', 'confirmed']).order('starts_at').limit(1);
  if (a.start_local) {
    const s = parseLocal(a.start_local, zone(ctx));
    q = db.from('bookings').select('*').eq('client_id', c.id)
      .gte('starts_at', s.minus({ minutes: 1 }).toUTC().toISO()!).lte('starts_at', s.plus({ minutes: 1 }).toUTC().toISO()!).limit(1);
  } else {
    q = q.gte('starts_at', DateTime.now().minus({ hours: 12 }).toUTC().toISO()!);
  }
  const b = (must(await q) as any[])[0];
  if (!b) throw new Error(`No matching booking found for ${c.full_name}.`);
  return b;
}

export async function loadPlan(trainerId: string, planId: string) {
  const plan = must(await db.from('workout_plans').select('*').eq('id', planId).eq('trainer_id', trainerId).single()) as any;
  const items = must(await db.from('workout_plan_items').select('*, exercises(name)').eq('plan_id', planId).order('day_label').order('position')) as any[];
  const days = new Map<string, any[]>();
  for (const i of items) {
    days.set(i.day_label, [...(days.get(i.day_label) ?? []), { name: i.exercises?.name, sets: i.sets, reps: i.reps, target_weight_kg: i.target_weight_kg, rest_seconds: i.rest_seconds, notes: i.notes }]);
  }
  return { ...plan, notes: plan.generation_inputs?.coach_notes, days: [...days.entries()].map(([day_label, exercises]) => ({ day_label, exercises })) };
}

export function formatPlan(plan: any) {
  const lines = [`*${plan.title ?? 'Workout plan'}*`];
  if (plan.goal) lines.push(`Goal: ${plan.goal}`);
  for (const d of plan.days ?? []) {
    lines.push('', `*${d.day_label}*`);
    for (const e of d.exercises ?? []) {
      lines.push(`• ${e.name} – ${e.sets ?? '?'}×${e.reps ?? '?'}${e.target_weight_kg ? ` @ ${e.target_weight_kg} kg` : ''}${e.rest_seconds ? `, rest ${e.rest_seconds}s` : ''}${e.notes ? ` (${e.notes})` : ''}`);
    }
  }
  if (plan.notes) lines.push('', plan.notes);
  return lines.join('\n');
}

/** Friendly error when the diet_plans migration has not been applied yet. */
export function dietTableMissing(err: { code?: string; message: string }) {
  return err.code === '42P01' || err.code === 'PGRST205' || /diet_plans/.test(err.message) && /exist|schema cache/i.test(err.message)
    ? 'Diet plans need a one-time database update: run supabase/migrations/20261213000000_diet_plans.sql in the Supabase SQL editor.'
    : null;
}
