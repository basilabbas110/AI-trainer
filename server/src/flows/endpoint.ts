import { DateTime } from 'luxon';
import { db } from '../clients.js';
import { availableSlots, clientBalance, logOutbound } from '../services.js';
import { fmtDate, fmtDateTime, fmtMoney, fmtTime } from '../time.js';
import { sendTextOrTemplate } from '../whatsapp.js';
import { owned, runTool, shortId } from '../clientMenu.js';
import { formatPlan, loadPlan } from '../agent/trainerTools.js';
import { decryptRequest, encryptResponse, flowPrivateKey, FlowDecryptError, readFlowToken, verifyFlowSignature } from './crypto.js';

/*
 * Data endpoint for the "Trainer CRM" WhatsApp Flow (server/flows/crm.flow.json).
 * Meta calls it on INIT and on every data_exchange action; we answer with the next
 * screen and its data. All reads/writes are scoped to the trainer named in the signed
 * flow_token, and writes reuse the AI tools' handlers (same validation and side effects).
 */

type Trainer = any;
type Item = { id: string; title: string; description?: string };
type Reply = { screen: string; data: Record<string, unknown> };

const md = (s: string) => s.replace(/\r/g, '').trim() || ' ';
const cell = (s: unknown) => String(s ?? '').replace(/\|/g, '/').replace(/\n/g, ' ');
const table = (head: string[], rows: unknown[][]) =>
  rows.length ? `| ${head.join(' | ')} |\n|${head.map(() => '---').join('|')}|\n${rows.map((r) => `| ${r.map(cell).join(' | ')} |`).join('\n')}` : '_None yet._';
const money = (rows: { amount: any; currency: string }[]) => {
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.currency, (m.get(r.currency) ?? 0) + Number(r.amount));
  return [...m.entries()].map(([c, v]) => fmtMoney(v, c)).join(' + ');
};
const close: Item = { id: 'close', title: 'Close', description: 'Back to WhatsApp' };
const STATUS: Record<string, string> = { active: 'Active', paused: 'Paused', archived: 'Archived' };

// ------------------------------------------------------------------ screens

async function home(t: Trainer): Promise<Reply> {
  const tz = t.timezone;
  const now = DateTime.now().setZone(tz);
  const [clients, today, pending, plans, vids] = await Promise.all([
    db.from('clients').select('status').eq('trainer_id', t.id).is('deleted_at', null),
    db.from('bookings').select('id', { count: 'exact', head: true }).eq('trainer_id', t.id).neq('status', 'cancelled').gte('starts_at', now.startOf('day').toUTC().toISO()!).lte('starts_at', now.endOf('day').toUTC().toISO()!),
    db.from('payments').select('amount, currency').eq('trainer_id', t.id).eq('status', 'pending'),
    db.from('workout_plans').select('id', { count: 'exact', head: true }).eq('trainer_id', t.id).eq('status', 'draft'),
    db.from('video_analyses').select('id', { count: 'exact', head: true }).eq('trainer_id', t.id).is('reviewed_at', null),
  ]);
  const cl = (clients.data ?? []) as any[];
  const pend = (pending.data ?? []) as any[];
  return {
    screen: 'HOME',
    // NavigationList descriptions are limited to 20 characters.
    data: {
      clients_hint: `${cl.length} total, ${cl.filter((c) => c.status === 'active').length} active`.slice(0, 20),
      today_hint: `${today.count ?? 0} session${today.count === 1 ? '' : 's'}`.slice(0, 20),
      pay_hint: (pend.length ? `${money(pend)}` : 'Nothing pending').slice(0, 20),
      review_hint: `${plans.count ?? 0} plans, ${vids.count ?? 0} videos`.slice(0, 20),
    },
  };
}

async function clientOptions(t: Trainer, withMeta = false): Promise<Item[]> {
  const { data } = await db.from('clients').select('id, full_name, status').eq('trainer_id', t.id).is('deleted_at', null).order('full_name').limit(200);
  const rows = ((data ?? []) as any[]).sort((a, b) => Number(a.status !== 'active') - Number(b.status !== 'active') || a.full_name.localeCompare(b.full_name));
  if (!withMeta) return rows.map((c) => ({ id: c.id, title: c.full_name.slice(0, 30) }));
  const { data: bal } = await db.from('client_session_balance').select('client_id, sessions_remaining').eq('trainer_id', t.id);
  const left = new Map((bal ?? []).map((b: any) => [b.client_id, Number(b.sessions_remaining)]));
  return rows.map((c) => ({ id: c.id, title: c.full_name.slice(0, 30), description: `${STATUS[c.status] ?? c.status} · ${left.get(c.id) ?? 0} sessions left · ID ${shortId(c.id)}` }));
}

async function clients(t: Trainer): Promise<Reply> {
  const items = await clientOptions(t, true);
  if (!items.length) return detail('# Clients\nYou have no clients yet. Add one by messaging the assistant, e.g. *Add Sadiq, paid 500 USD for 10 sessions*.', 'none', [close]);
  const active = items.filter((i) => i.description?.startsWith('Active')).length;
  return { screen: 'CLIENTS', data: { clients: items, summary: `${items.length} clients, ${active} active. Open the list and type to search.` } };
}

async function clientProfile(t: Trainer, clientId: string): Promise<Reply> {
  const c = await owned('clients', t.id, clientId);
  if (!c) return detail('Client not found.', 'none', [close]);
  const tz = t.timezone;
  const nowIso = new Date().toISOString();
  const [bal, done, pays, up, goals, meas, an] = await Promise.all([
    clientBalance(c.id),
    db.from('bookings').select('id', { count: 'exact', head: true }).eq('client_id', c.id).eq('trainer_id', t.id).eq('status', 'completed'),
    db.from('payments').select('amount, currency, status').eq('client_id', c.id).eq('trainer_id', t.id),
    db.from('bookings').select('starts_at').eq('client_id', c.id).eq('trainer_id', t.id).gte('starts_at', nowIso).in('status', ['scheduled', 'confirmed']).order('starts_at').limit(3),
    db.from('goals').select('title').eq('client_id', c.id).eq('trainer_id', t.id).eq('status', 'active'),
    db.from('body_measurements').select('weight_kg, measurements').eq('client_id', c.id).eq('trainer_id', t.id).order('measured_on', { ascending: false }).limit(20),
    db.from('video_analyses').select('overall_score, exercises:detected_exercise_id(name)').eq('client_id', c.id).eq('trainer_id', t.id).order('created_at', { ascending: false }).limit(1),
  ]);
  const p = (pays.data ?? []) as any[];
  const ms = (meas.data ?? []) as any[];
  const w = ms.find((m) => m.weight_kg != null)?.weight_kg;
  const h = ms.find((m) => m.measurements?.height_cm)?.measurements?.height_cm;
  const a = ((an.data ?? []) as any[])[0];
  const profile = [
    `# ${c.full_name}`,
    `**${STATUS[c.status] ?? c.status}** · ID ${shortId(c.id)}${c.consent_given_at ? '' : ' · consent pending'}`,
    '',
    table(['Detail', 'Value'], [
      ['WhatsApp', c.phone ?? 'not set'],
      ['Goal', ((goals.data ?? []) as any[]).map((g) => g.title).join('; ') || 'not set'],
      ['Height', h ? `${h} cm` : 'not recorded'],
      ['Weight', w != null ? `${Number(w)} kg` : 'not recorded'],
      ['Experience', c.experience_level ?? 'not set'],
    ]),
    ...(c.physical_limitations ? ['', `**Limitations:** ${c.physical_limitations}`] : []),
    '',
    '## Sessions',
    table(['Purchased', 'Completed', 'Remaining'], [[bal.sessions_purchased, done.count ?? bal.sessions_used, bal.sessions_remaining]]),
    '',
    '## Payments',
    `Paid **${money(p.filter((x) => x.status === 'paid')) || '0'}**${p.some((x) => x.status === 'pending') ? ` · Pending **${money(p.filter((x) => x.status === 'pending'))}**` : ''}`,
    '',
    '## Upcoming',
    ...(((up.data ?? []) as any[]).length ? ((up.data ?? []) as any[]).map((b) => `- ${fmtDateTime(b.starts_at, tz)}`) : ['_Nothing booked_']),
    ...(a ? ['', `**Latest video:** ${a.exercises?.name ?? 'exercise'} ${a.overall_score != null ? `${Math.round(a.overall_score)}/100` : ''}`] : []),
  ].join('\n');
  return { screen: 'CLIENT', data: { client_id: c.id, profile: md(profile) } };
}

async function clientMenu(t: Trainer, clientId: string): Promise<Reply> {
  const c = await owned('clients', t.id, clientId, 'id');
  if (!c) return detail('Client not found.', 'none', [close]);
  const [pays, next] = await Promise.all([
    db.from('payments').select('amount, currency, status').eq('client_id', c.id).eq('trainer_id', t.id),
    db.from('bookings').select('starts_at').eq('client_id', c.id).eq('trainer_id', t.id).gte('starts_at', new Date().toISOString()).in('status', ['scheduled', 'confirmed']).order('starts_at').limit(1),
  ]);
  const p = (pays.data ?? []) as any[];
  const pending = p.filter((x) => x.status === 'pending');
  const n = ((next.data ?? []) as any[])[0];
  return {
    screen: 'CLIENT_MENU',
    data: {
      client_id: c.id,
      pay_hint: (pending.length ? `${money(pending)} due` : p.length ? 'All paid' : 'No payments yet').slice(0, 20),
      book_hint: (n ? `Next ${DateTime.fromISO(n.starts_at).setZone(t.timezone).toFormat('d LLL h:mma')}` : 'Nothing booked').slice(0, 20),
    },
  };
}

function detail(body: string, ref: string, actions: Item[]): Reply {
  return { screen: 'DETAIL', data: { body: md(body), ref, actions: actions.length ? actions : [close] } };
}

async function clientRecords(t: Trainer, kind: string, clientId: string): Promise<Reply> {
  const c = await owned('clients', t.id, clientId, 'id, full_name, phone');
  if (!c) return detail('Client not found.', 'none', [close]);
  const tz = t.timezone;
  const T = t.id;
  switch (kind) {
    case 'c_payments': {
      const [p, k] = await Promise.all([
        db.from('payments').select('id, amount, currency, status, method, paid_at, due_on, created_at, invoices(invoice_number)').eq('client_id', c.id).eq('trainer_id', T).order('created_at', { ascending: false }).limit(25),
        db.from('session_packages').select('name, sessions_total, sessions_used, sessions_remaining, price, currency, status').eq('client_id', c.id).eq('trainer_id', T).order('created_at', { ascending: false }).limit(5),
      ]);
      const pays = (p.data ?? []) as any[];
      const pending = pays.filter((x) => x.status === 'pending');
      const body = [
        `# Payments · ${c.full_name}`,
        `Paid **${money(pays.filter((x) => x.status === 'paid')) || '0'}** · Pending **${money(pending) || '0'}**`,
        '',
        table(['Date', 'Amount', 'Status', 'Invoice'], pays.map((x) => [fmtDate(x.paid_at ?? x.created_at, tz).slice(4), fmtMoney(x.amount, x.currency), x.status === 'pending' && x.due_on ? `pending, due ${fmtDate(x.due_on, tz).slice(4, 10)}` : x.status, x.invoices?.[0]?.invoice_number ?? '–'])),
        '',
        '## Packages',
        table(['Package', 'Used', 'Left', 'Price'], ((k.data ?? []) as any[]).map((x) => [x.name ?? `${x.sessions_total} sessions`, `${x.sessions_used}/${x.sessions_total}`, x.sessions_remaining, fmtMoney(x.price, x.currency)])),
      ].join('\n');
      const acts: Item[] = pending.slice(0, 3).flatMap((x) => [
        { id: `paid:${x.id}`, title: `Mark ${fmtMoney(x.amount, x.currency)} paid` },
        ...(c.phone ? [{ id: `remind:${x.id}`, title: `Remind about ${fmtMoney(x.amount, x.currency)}`, description: `WhatsApp to ${c.full_name}` }] : []),
      ]);
      return detail(body, `client:${c.id}`, [...acts, close]);
    }
    case 'c_bookings': {
      const now = new Date().toISOString();
      const [up, past] = await Promise.all([
        db.from('bookings').select('starts_at, status, location').eq('client_id', c.id).eq('trainer_id', T).gte('starts_at', now).in('status', ['scheduled', 'confirmed']).order('starts_at').limit(15),
        db.from('bookings').select('id, starts_at, status').eq('client_id', c.id).eq('trainer_id', T).lt('starts_at', now).order('starts_at', { ascending: false }).limit(10),
      ]);
      const label: Record<string, string> = { completed: 'Attended', no_show: 'No-show', cancelled: 'Cancelled', scheduled: 'Not marked', confirmed: 'Not marked' };
      const pastRows = (past.data ?? []) as any[];
      const body = [
        `# Bookings · ${c.full_name}`,
        '## Upcoming',
        table(['When', 'Where'], ((up.data ?? []) as any[]).map((b) => [fmtDateTime(b.starts_at, tz), b.location ?? '–'])),
        '',
        '## Recent',
        table(['When', 'Status'], pastRows.map((b) => [fmtDateTime(b.starts_at, tz), label[b.status] ?? b.status])),
      ].join('\n');
      const open = pastRows.filter((b) => ['scheduled', 'confirmed'].includes(b.status)).slice(0, 2);
      return detail(body, `client:${c.id}`, [
        ...open.flatMap((b) => [
          { id: `attended:${b.id}`, title: 'Mark attended', description: fmtDateTime(b.starts_at, tz) },
          { id: `noshow:${b.id}`, title: 'Mark no-show', description: fmtDateTime(b.starts_at, tz) },
        ]),
        close,
      ]);
    }
    case 'c_workouts': {
      const [sets, plans] = await Promise.all([
        db.from('exercise_sets').select('performed_on, reps, weight_kg, exercises(name)').eq('client_id', c.id).eq('trainer_id', T).order('performed_on', { ascending: false }).limit(300),
        db.from('workout_plans').select('id, title, status, created_at').eq('client_id', c.id).eq('trainer_id', T).order('created_at', { ascending: false }).limit(5),
      ]);
      const byDayEx = new Map<string, { sets: number; reps: string[]; top: number }>();
      for (const s of (sets.data ?? []) as any[]) {
        const k = `${s.performed_on}|${s.exercises?.name ?? 'Exercise'}`;
        const e = byDayEx.get(k) ?? { sets: 0, reps: [], top: 0 };
        e.sets++;
        e.reps.push(String(s.reps ?? '?'));
        e.top = Math.max(e.top, Number(s.weight_kg ?? 0));
        byDayEx.set(k, e);
      }
      const rows = [...byDayEx.entries()].slice(0, 25).map(([k, e]) => {
        const [day, ex] = k.split('|');
        return [fmtDate(day, tz).slice(4, 10), ex, `${e.sets}×${e.reps.join('/')}`, e.top ? `${e.top} kg` : '–'];
      });
      const pl = (plans.data ?? []) as any[];
      const body = [`# Workouts · ${c.full_name}`, table(['Date', 'Exercise', 'Sets', 'Top'], rows), '', '## Plans', table(['Plan', 'Status'], pl.map((p) => [p.title, p.status]))].join('\n');
      const draft = pl.find((p) => p.status === 'draft' || p.status === 'approved');
      return detail(body, `client:${c.id}`, [...(draft && c.phone ? [{ id: `send_plan:${draft.id}`, title: 'Approve & send draft plan', description: draft.title.slice(0, 60) }] : []), close]);
    }
    case 'c_progress': {
      const [meas, prs, forms, goals, exs] = await Promise.all([
        db.from('body_measurements').select('measured_on, weight_kg, body_fat_pct, measurements').eq('client_id', c.id).eq('trainer_id', T).order('measured_on', { ascending: false }).limit(10),
        db.from('personal_records').select('exercise_id, weight_kg, reps, performed_on').eq('client_id', c.id),
        db.from('form_score_history').select('exercise_id, overall_score').eq('client_id', c.id).order('created_at').limit(50),
        db.from('goals').select('title, status, target_date').eq('client_id', c.id).eq('trainer_id', T),
        db.from('exercises').select('id, name'),
      ]);
      const name = new Map((exs.data ?? []).map((e: any) => [e.id, e.name]));
      const scores = new Map<string, number[]>();
      for (const f of (forms.data ?? []) as any[]) scores.set(f.exercise_id, [...(scores.get(f.exercise_id) ?? []), Number(f.overall_score)]);
      const body = [
        `# Progress · ${c.full_name}`,
        '## Body',
        table(['Date', 'Weight', 'Body fat', 'Other'], ((meas.data ?? []) as any[]).map((m) => [fmtDate(m.measured_on, tz).slice(4), m.weight_kg != null ? `${Number(m.weight_kg)} kg` : '–', m.body_fat_pct != null ? `${Number(m.body_fat_pct)}%` : '–', Object.entries(m.measurements ?? {}).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(', ') || '–'])),
        '',
        '## Personal records',
        table(['Exercise', 'Best', 'Date'], ((prs.data ?? []) as any[]).slice(0, 12).map((p) => [name.get(p.exercise_id) ?? 'Exercise', `${Number(p.weight_kg)} kg × ${p.reps}`, fmtDate(p.performed_on, tz).slice(4)])),
        '',
        '## Technique',
        table(['Exercise', 'First', 'Latest'], [...scores.entries()].map(([id, s]) => [name.get(id) ?? 'Exercise', Math.round(s[0]), Math.round(s[s.length - 1])])),
        '',
        '## Goals',
        table(['Goal', 'Status'], ((goals.data ?? []) as any[]).map((g) => [g.title, g.status])),
      ].join('\n');
      return detail(body, `client:${c.id}`, [close]);
    }
    case 'c_diet': {
      const r = await db.from('diet_plans').select('id, title, content, status, sent_at').eq('client_id', c.id).eq('trainer_id', T).order('created_at', { ascending: false }).limit(1);
      if (r.error) return detail('# Diet plan\nDiet plans need the diet_plans database migration.', 'none', [close]);
      const d = ((r.data ?? []) as any[])[0];
      if (!d) return detail(`# Diet plan · ${c.full_name}\n_No diet plan yet._ Ask the assistant: *create a diet plan for ${c.full_name.split(' ')[0]}*.`, `client:${c.id}`, [close]);
      return detail(`# ${d.title}\n**${d.status}**${d.sent_at ? ` · sent ${fmtDate(d.sent_at, tz)}` : ''}\n\n${String(d.content).replace(/\*([^*\n]+)\*/g, '**$1**').slice(0, 6000)}`, `client:${c.id}`, [
        ...(d.status !== 'sent' && c.phone ? [{ id: `send_diet:${d.id}`, title: 'Send to client' }] : []),
        close,
      ]);
    }
    case 'c_videos': {
      const { data } = await db.from('video_analyses').select('created_at, overall_score, rep_count, reviewed_at, coaching_feedback, exercises:detected_exercise_id(name)').eq('client_id', c.id).eq('trainer_id', T).order('created_at', { ascending: false }).limit(10);
      const a = (data ?? []) as any[];
      const body = [
        `# Videos · ${c.full_name}`,
        table(['Date', 'Exercise', 'Score', 'Reps', 'Reviewed'], a.map((x) => [fmtDate(x.created_at, tz).slice(4, 10), x.exercises?.name ?? '–', x.overall_score != null ? `${Math.round(x.overall_score)}/100` : '–', x.rep_count ?? '–', x.reviewed_at ? 'yes' : 'no'])),
        ...(a[0]?.coaching_feedback ? ['', '## Latest feedback', String(a[0].coaching_feedback).slice(0, 1500)] : []),
        '',
        '_Scores are automatic estimates; review before sharing._',
      ].join('\n');
      return detail(body, `client:${c.id}`, [close]);
    }
  }
  return detail('Unknown record.', 'none', [close]);
}

async function pick(t: Trainer, go: string): Promise<Reply> {
  const tz = t.timezone;
  const now = DateTime.now().setZone(tz);
  if (go === 'today' || go === 'week') {
    const to = go === 'today' ? now.endOf('day') : now.plus({ days: 6 }).endOf('day');
    const { data } = await db.from('bookings').select('id, starts_at, status, clients(full_name)').eq('trainer_id', t.id).neq('status', 'cancelled')
      .gte('starts_at', now.startOf('day').toUTC().toISO()!).lte('starts_at', to.toUTC().toISO()!).order('starts_at');
    const all = (data ?? []) as any[];
    const label: Record<string, string> = { completed: 'attended', no_show: 'no-show', scheduled: 'not marked', confirmed: 'not marked' };
    const items = all.filter((b) => ['scheduled', 'confirmed'].includes(b.status)).slice(0, 20).map((b) => ({ id: b.id, title: (b.clients?.full_name ?? 'Client').slice(0, 30), description: go === 'today' ? fmtTime(b.starts_at, tz) : fmtDateTime(b.starts_at, tz) }));
    const heading = go === 'today' ? `Today, ${now.toFormat('ccc d LLL')}` : 'Next 7 days';
    if (!items.length) {
      return detail(`# ${heading}\n${all.length ? table(['When', 'Client', 'Status'], all.map((b) => [fmtDateTime(b.starts_at, tz), b.clients?.full_name, label[b.status] ?? b.status])) : '_No sessions._'}\n\nBook one from the menu (Book session).`, 'none', [close]);
    }
    const marked = all.length - items.length;
    return { screen: 'PICK', data: { heading, intro: `${all.length} session(s)${marked ? `, ${marked} already marked` : ''}. Choose one to mark attendance.`, kind: 'booking', items, cta: 'Mark attendance' } };
  }
  if (go === 'pending') {
    const { data } = await db.from('payments').select('id, amount, currency, due_on, clients(full_name)').eq('trainer_id', t.id).eq('status', 'pending').order('due_on', { ascending: true, nullsFirst: false }).limit(20);
    const p = (data ?? []) as any[];
    if (!p.length) return detail('# Pending payments\nNothing pending. 🎉', 'none', [close]);
    const today = now.toISODate()!;
    return {
      screen: 'PICK',
      data: {
        heading: 'Pending payments', intro: `${p.length} pending, ${money(p)} in total. Choose one to mark paid or send a reminder.`, kind: 'payment', cta: 'Open payment',
        items: p.map((x) => ({ id: x.id, title: `${x.clients?.full_name ?? 'Client'} · ${fmtMoney(x.amount, x.currency)}`.slice(0, 30), description: x.due_on ? `${x.due_on < today ? 'Overdue since' : 'Due'} ${fmtDate(x.due_on, tz)}` : 'No due date' })),
      },
    };
  }
  if (go === 'review') {
    const [plans, vids] = await Promise.all([
      db.from('workout_plans').select('id, title, clients(full_name)').eq('trainer_id', t.id).eq('status', 'draft').order('created_at', { ascending: false }).limit(10),
      db.from('video_analyses').select('id, client_id, overall_score, clients(full_name), exercises:detected_exercise_id(name)').eq('trainer_id', t.id).is('reviewed_at', null).order('created_at', { ascending: false }).limit(10),
    ]);
    const items: Item[] = [
      ...((plans.data ?? []) as any[]).map((p) => ({ id: `plan:${p.id}`, title: `Plan · ${p.clients?.full_name ?? ''}`.slice(0, 30), description: p.title.slice(0, 100) })),
      ...((vids.data ?? []) as any[]).map((v) => ({ id: `video:${v.client_id}`, title: `Video · ${v.clients?.full_name ?? ''}`.slice(0, 30), description: `${v.exercises?.name ?? 'Exercise'}${v.overall_score != null ? ` · ${Math.round(v.overall_score)}/100` : ''}` })),
    ];
    if (!items.length) return detail('# Workouts to review\nNo draft plans or unreviewed videos.', 'none', [close]);
    return { screen: 'PICK', data: { heading: 'Workouts to review', intro: 'Draft plans waiting for approval and videos waiting for your review.', kind: 'review', items: items.slice(0, 20), cta: 'Open' } };
  }
  if (go === 'diets') {
    const r = await db.from('diet_plans').select('id, title, status, clients(full_name)').eq('trainer_id', t.id).order('created_at', { ascending: false }).limit(20);
    if (r.error) return detail('# Diet plans\nDiet plans need the diet_plans database migration.', 'none', [close]);
    const d = (r.data ?? []) as any[];
    if (!d.length) return detail('# Diet plans\nNo diet plans yet. Ask the assistant: *create a diet plan for Sadiq, 2200 kcal*.', 'none', [close]);
    return { screen: 'PICK', data: { heading: 'Diet plans', intro: 'Drafts first. Choose one to read or send.', kind: 'diet', cta: 'Open plan', items: d.sort((a, b) => Number(a.status === 'sent') - Number(b.status === 'sent')).map((x) => ({ id: x.id, title: (x.clients?.full_name ?? 'Client').slice(0, 30), description: `${x.status === 'sent' ? 'Sent' : 'Draft'} · ${x.title}`.slice(0, 100) })) } };
  }
  // revenue
  const [month, recent, pending] = await Promise.all([
    db.from('payments').select('amount, currency').eq('trainer_id', t.id).eq('status', 'paid').gte('paid_at', now.startOf('month').toUTC().toISO()!),
    db.from('payments').select('amount, currency, paid_at, method, clients(full_name)').eq('trainer_id', t.id).eq('status', 'paid').order('paid_at', { ascending: false }).limit(15),
    db.from('payments').select('amount, currency').eq('trainer_id', t.id).eq('status', 'pending'),
  ]);
  return detail([
    `# Revenue · ${now.toFormat('LLLL yyyy')}`,
    table(['Received this month', 'Pending'], [[money((month.data ?? []) as any[]) || '0', money((pending.data ?? []) as any[]) || '0']]),
    '',
    '## Latest payments',
    table(['Date', 'Client', 'Amount', 'Method'], ((recent.data ?? []) as any[]).map((p) => [fmtDate(p.paid_at, tz).slice(4, 10), p.clients?.full_name, fmtMoney(p.amount, p.currency), (p.method ?? '–').replace('_', ' ')])),
  ].join('\n'), 'none', [close]);
}

async function picked(t: Trainer, kind: string, id: string): Promise<Reply> {
  const tz = t.timezone;
  if (kind === 'booking') {
    const b = await owned('bookings', t.id, id, 'id, starts_at, status, clients(full_name)');
    if (!b) return detail('Session not found.', 'none', [close]);
    return { screen: 'ATTEND', data: { booking_id: b.id, body: md(`## ${b.clients?.full_name}\n${fmtDateTime(b.starts_at, tz)}`) } };
  }
  if (kind === 'payment') {
    const p = await owned('payments', t.id, id, 'id, client_id, amount, currency, status, due_on, notes, clients(full_name, phone)');
    if (!p) return detail('Payment not found.', 'none', [close]);
    const pending = p.status === 'pending';
    return detail(
      `# ${fmtMoney(p.amount, p.currency)}\n**${p.clients?.full_name}** · ${p.status}${p.due_on ? ` · due ${fmtDate(p.due_on, tz)}` : ''}${p.notes ? `\n\n${p.notes}` : ''}`,
      `client:${p.client_id}`,
      [...(pending ? [{ id: `paid:${p.id}`, title: 'Mark as paid', description: 'Invoice is issued automatically' }] : []), ...(pending && p.clients?.phone ? [{ id: `remind:${p.id}`, title: 'Send reminder', description: `WhatsApp to ${p.clients.full_name}` }] : []), close],
    );
  }
  if (kind === 'review') {
    const [type, ref] = id.split(':');
    if (type === 'video') return clientRecords(t, 'c_videos', ref);
    const plan = await loadPlan(t.id, ref).catch(() => null);
    if (!plan) return detail('Plan not found.', 'none', [close]);
    const c = await owned('clients', t.id, plan.client_id, 'full_name, phone');
    return detail(`# ${c?.full_name ?? ''}\n${formatPlan(plan).replace(/\*([^*\n]+)\*/g, '**$1**').slice(0, 8000)}`, `client:${plan.client_id}`, [
      ...(c?.phone ? [{ id: `send_plan:${plan.id}`, title: 'Approve & send', description: `WhatsApp to ${c.full_name}` }] : [{ id: `approve_plan:${plan.id}`, title: 'Approve' }]),
      close,
    ]);
  }
  if (kind === 'diet') {
    const d = await owned('diet_plans', t.id, id, 'client_id');
    return d ? clientRecords(t, 'c_diet', d.client_id) : detail('Diet plan not found.', 'none', [close]);
  }
  return detail('Unknown item.', 'none', [close]);
}

const done = (body: string): Reply => ({ screen: 'DONE', data: { body: md(body) } });

async function detailAction(t: Trainer, action: string, flowToken: string): Promise<Reply | object> {
  const [op, id] = action.split(':');
  const phone = t.whatsapp_number;
  if (op === 'close' || !id) return { screen: 'SUCCESS', data: { extension_message_response: { params: { flow_token: flowToken, result: 'closed' } } } };
  if (op === 'paid') {
    const p = await owned('payments', t.id, id, 'id, client_id, amount, currency, status, clients(full_name)');
    if (!p) return done('Payment not found.');
    if (p.status !== 'pending') return done(`## Already ${p.status}\n${fmtMoney(p.amount, p.currency)} from **${p.clients?.full_name}**.`);
    const r = await runTool(t, phone, 'mark_payment_paid', { client: p.client_id, payment_id: p.id });
    return done(r?.error ? `## Not saved\n${r.error}` : `## Payment received\n**${fmtMoney(p.amount, p.currency)}** from **${p.clients?.full_name}** marked as paid.\n\nThe invoice is issued automatically.`);
  }
  if (op === 'remind') {
    const p = await owned('payments', t.id, id, 'id, client_id, amount, currency, status, due_on, stripe_checkout_url, clients(full_name, phone)');
    if (!p?.clients?.phone || p.status !== 'pending') return done('Nothing to remind about.');
    const msg = `Hi ${p.clients.full_name.split(' ')[0]}, a friendly reminder from ${t.full_name ?? 'your trainer'}: your payment of *${fmtMoney(p.amount, p.currency)}*${p.due_on ? ` (due ${fmtDate(p.due_on, t.timezone)})` : ''} is still pending.${p.stripe_checkout_url ? `\nPay by card: ${p.stripe_checkout_url}` : ''}\nThank you! 🙏`;
    await logOutbound(t.id, p.client_id, p.clients.phone, msg, await sendTextOrTemplate(p.clients.phone, msg));
    return done(`## Reminder sent\nTo **${p.clients.full_name}**:\n\n${msg.replace(/\*([^*\n]+)\*/g, '**$1**')}`);
  }
  if (op === 'attended' || op === 'noshow') return attend(t, id, op === 'attended' ? 'attended' : 'no_show');
  if (op === 'send_plan' || op === 'approve_plan') {
    const plan = await owned('workout_plans', t.id, id, 'id, title, status');
    if (!plan) return done('Plan not found.');
    if (plan.status === 'sent') return done(`"${plan.title}" was already sent.`);
    const r = await runTool(t, phone, 'approve_and_send_plan', { plan_id: plan.id, send: op === 'send_plan' });
    return done(r?.sent ? `## Plan sent\n"${plan.title}" was approved and sent on WhatsApp.` : `## Plan approved\n"${plan.title}"${r?.reason ? `\n\nNot sent: ${r.reason}` : ''}`);
  }
  if (op === 'send_diet') {
    const d = await owned('diet_plans', t.id, id, 'id, client_id, title, status');
    if (!d) return done('Diet plan not found.');
    if (d.status === 'sent') return done(`"${d.title}" was already sent.`);
    const r = await runTool(t, phone, 'send_diet_plan', { client: d.client_id, diet_plan_id: d.id });
    return done(r?.sent ? `## Diet plan sent\n"${d.title}" sent to **${r.client}**.` : `## Not sent\n${r?.error ?? 'Unknown error'}`);
  }
  return done('Unknown action.');
}

async function attend(t: Trainer, bookingId: string, outcome: string): Promise<Reply> {
  const b = await owned('bookings', t.id, bookingId, 'id, starts_at, status, clients(full_name)');
  if (!b) return done('Session not found.');
  if (!['scheduled', 'confirmed'].includes(b.status)) return done(`## Already marked\n${b.clients?.full_name} · ${fmtDateTime(b.starts_at, t.timezone)} is **${b.status.replace('_', '-')}**.`);
  const r = await runTool(t, t.whatsapp_number, 'mark_attendance', { booking_id: b.id, attended: outcome === 'attended' });
  if (r?.error) return done(`## Not saved\n${r.error}`);
  return done(`## ${outcome === 'attended' ? 'Attended' : 'No-show'}\n**${b.clients?.full_name}** · ${fmtDateTime(b.starts_at, t.timezone)}\n\nSessions left: **${r.sessions_remaining}**${r.note ? `\n\n${r.note}` : ''}`);
}

async function payForm(t: Trainer, clientId?: string, error?: string): Promise<Reply> {
  const clients = await clientOptions(t);
  const currencies = [...new Set([t.default_currency, 'USD', 'GBP', 'EUR', 'AED', 'INR', 'PKR'])].map((c) => ({ id: c, title: c }));
  const preset = clientId && clients.some((c) => c.id === clientId) ? clientId : clients[0]?.id;
  if (!preset) return detail('Add a client first.', 'none', [close]);
  return { screen: 'PAY_FORM', data: { clients, client_id: preset, currencies, currency: t.default_currency, ...(error ? { error_message: error } : {}) } };
}

async function bookForm(t: Trainer, clientId?: string, date?: string, error?: string, keepClient?: string): Promise<Reply> {
  const tz = t.timezone;
  const clients = await clientOptions(t);
  const preset = [keepClient, clientId].find((x) => x && clients.some((c) => c.id === x)) ?? clients[0]?.id;
  if (!preset) return detail('Add a client first.', 'none', [close]);
  const now = DateTime.now().setZone(tz);
  let slots: Item[] = [{ id: 'none', title: 'Pick a date first' }];
  let hint = 'Pick a date to see your free slots.';
  let visible = false;
  if (date) {
    const free = (await availableSlots(t, date, t.default_session_minutes).catch(() => [])).filter((s) => s > DateTime.now());
    const d = DateTime.fromISO(date, { zone: tz });
    if (free.length) {
      slots = free.slice(0, 200).map((s) => ({ id: s.toFormat('HH:mm'), title: s.toFormat('h:mm a') }));
      hint = `${free.length} free slot(s) on ${d.toFormat('cccc d LLL')}.`;
      visible = true;
    } else {
      slots = [{ id: 'none', title: 'No free slots' }];
      hint = `No free slots on ${d.toFormat('cccc d LLL')} inside your working hours. Choose another date, or ask the assistant to book outside hours.`;
    }
  }
  const durations = [...new Set([t.default_session_minutes, 30, 45, 60, 90, 120])].map((m) => ({ id: String(m), title: `${m} min` }));
  return {
    screen: 'BOOK_FORM',
    data: {
      clients, client_id: preset, min_date: now.toISODate(), max_date: now.plus({ months: 3 }).toISODate(), slots, slots_visible: visible, slots_hint: hint,
      durations, duration: String(t.default_session_minutes), ...(error ? { error_message: error } : {}),
    },
  };
}

// ------------------------------------------------------------------ dispatcher

export async function flowReply(t: Trainer, req: any): Promise<Reply | object> {
  const action = req.action;
  const d = req.data ?? {};
  if (action === 'INIT' || action === 'BACK') return home(t);
  switch (d.go) {
    case 'clients': return clients(t);
    case 'client': return clientProfile(t, d.client_id);
    case 'client_menu': return clientMenu(t, d.client_id);
    case 'c_payments': case 'c_bookings': case 'c_workouts': case 'c_progress': case 'c_diet': case 'c_videos':
      return clientRecords(t, d.go, d.client_id);
    case 'today': case 'week': case 'pending': case 'review': case 'diets': case 'revenue':
      return pick(t, d.go);
    case 'pick': return picked(t, d.kind, d.id);
    case 'detail_action': return detailAction(t, String(d.action ?? 'close'), req.flow_token);
    case 'attend_submit': return attend(t, d.booking_id, d.outcome);
    case 'pay_form': return payForm(t, d.client_id);
    case 'pay_submit': {
      const amount = Number(String(d.amount ?? '').replace(/[^\d.]/g, ''));
      if (!(amount > 0)) return payForm(t, d.client_id, 'Enter an amount above 0');
      if (d.status === 'pending' && !d.due) { /* due date is optional */ }
      const sessions = Number(d.sessions || 0);
      const r = await runTool(t, t.whatsapp_number, 'record_payment', {
        client: d.client_id, amount, currency: d.currency, status: d.status === 'pending' ? 'pending' : 'paid',
        method: d.status === 'paid' && d.method ? d.method : undefined, due_on: d.status === 'pending' && d.due ? d.due : undefined, sessions: sessions || undefined,
      });
      return done(`## ${r.status === 'paid' ? 'Payment received' : 'Pending payment recorded'}\n**${r.amount}** · **${r.client}**${sessions ? `\n\n${sessions} sessions added.` : ''}\n\nSessions left: **${r.balance?.sessions_remaining ?? 0}**${r.status === 'paid' ? '\n\nThe invoice is issued automatically.' : ''}`);
    }
    case 'book_form': return bookForm(t, d.client_id);
    case 'book_slots': return bookForm(t, undefined, d.date, undefined, d.client_id);
    case 'book_submit': {
      if (!d.time || d.time === 'none') return bookForm(t, undefined, d.date, 'Choose a free slot', d.client_id);
      const repeat = Number(d.repeat || 0);
      const day = DateTime.fromISO(d.date);
      const r = await runTool(t, t.whatsapp_number, 'book_session', {
        client: d.client_id, start_local: `${d.date}T${d.time}`, minutes: Number(d.minutes) || undefined,
        ...(repeat ? { weekly_days: [['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'][day.weekday - 1]], weeks: repeat } : {}),
      });
      if (r?.error) return bookForm(t, undefined, d.date, String(r.error).replace(/\s*Ask the trainer.*$/i, '').slice(0, 80), d.client_id);
      const c = await owned('clients', t.id, d.client_id, 'full_name');
      return done(`## Session booked\n**${c?.full_name}** · ${day.toFormat('cccc d LLL')} at ${DateTime.fromFormat(d.time, 'HH:mm').toFormat('h:mm a')} (${d.minutes} min)${repeat ? `\n\nEvery ${day.toFormat('cccc')} for ${repeat} weeks.` : ''}${r.reminder ? `\n\n${r.reminder}.` : ''}`);
    }
  }
  return home(t);
}

/** HTTP handler: returns the encrypted body (or a plain status for errors). */
export async function handleFlowEndpoint(raw: string, signature: string | undefined): Promise<{ status: number; body: string }> {
  if (!verifyFlowSignature(raw, signature)) return { status: 432, body: 'bad signature' };
  const key = flowPrivateKey();
  if (!key) return { status: 500, body: 'flow private key not configured' };
  let req;
  try {
    req = decryptRequest(JSON.parse(raw), key);
  } catch (e) {
    // 421 tells WhatsApp to re-download our public key and retry.
    return { status: e instanceof FlowDecryptError ? 421 : 400, body: (e as Error).message };
  }
  const { body, aesKey, iv } = req;
  const reply = (r: unknown) => ({ status: 200, body: encryptResponse(r, aesKey, iv) });

  if (body.action === 'ping') return reply({ data: { status: 'active' } });
  if (body.data?.error) {
    console.warn('flow error notification:', body.data.error, body.data.error_message);
    return reply({ data: { acknowledged: true } });
  }
  const trainerId = readFlowToken(body.flow_token);
  if (!trainerId) return reply({ screen: 'DONE', data: { body: '## Session expired\nSend *menu* to the assistant for a new link.' } });
  const { data: trainer } = await db.from('trainers').select('*').eq('id', trainerId).maybeSingle();
  if (!trainer) return reply({ screen: 'DONE', data: { body: 'Account not found.' } });
  try {
    return reply(await flowReply(trainer, body));
  } catch (e) {
    console.error('flow endpoint error', e);
    return reply({ screen: 'DONE', data: { body: `## Something went wrong\n${String((e as Error).message).slice(0, 300)}` } });
  }
}
