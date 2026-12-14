import { DateTime } from 'luxon';
import { db, must } from './clients.js';
import { clientBalance, logOutbound } from './services.js';
import { fmtDate, fmtDateTime, fmtMoney, fmtTime } from './time.js';
import { sendButtons, sendList, sendText, sendTextOrTemplate, type ListRow } from './whatsapp.js';
import { formatPlan, loadPlan, trainerTools } from './agent/trainerTools.js';
import { flowsEnabled, sendCrmFlow } from './flows/send.js';

/*
 * WhatsApp CRM for the trainer: main menu, client directory, profile cards, record
 * sections and management screens (payments, sessions, workouts, diet, progress),
 * driven by interactive list / button taps.
 *
 * Interactive ids look like "cm_<verb>_<arg>…" and carry record UUIDs, never names.
 * Every tap re-loads the record filtered by the tapping trainer's id, so a forged or
 * stale id can't reveal or change another trainer's data. Actions (mark paid, attendance,
 * send plan) reuse the AI tools' handlers, so both paths behave identically.
 */

type Trainer = { id: string; timezone: string; full_name?: string; whatsapp_number?: string };
type ClientSection = 'open' | 'menu' | 'wk' | 'pay' | 'bk' | 'prog' | 'diet' | 'vid' | 'hist';
type DirAction = 'open' | 'wk' | 'pay' | 'bk' | 'prog' | 'diet' | 'vid' | 'hist';
type DirFilter = 'all' | 'active' | 'inactive';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLIENT_SECTIONS = new Set<ClientSection>(['open', 'menu', 'wk', 'pay', 'bk', 'prog', 'diet', 'vid', 'hist']);
const PAGE = 7; // directory rows per page (+ paging, filter and menu rows ≤ 10, the WhatsApp maximum)

/** Short, human-friendly client id shown in lists: first 8 hex characters of the UUID. */
export const shortId = (id: string) => id.slice(0, 8).toUpperCase();

const STATUS_LABEL: Record<string, string> = { active: 'Active', paused: 'Inactive (paused)', archived: 'Inactive (archived)' };
const SECTION_NAME: Record<string, string> = { wk: 'workout history', pay: 'payment history', bk: 'bookings', prog: 'fitness progress', diet: 'diet plan', vid: 'video analyses', hist: 'activity history' };

export const runTool = async (trainer: Trainer, phone: string, name: string, args: Record<string, unknown>) =>
  trainerTools.find((t) => t.name === name)!.handler(args, { trainer, phone }) as Promise<any>;

// ------------------------------------------------------------------ per-phone state
// Options of the last menu (typing "2" works when a phone shows the text fallback),
// and whether the next text is a client search.
const lastMenu = new Map<string, { ids: string[]; at: number }>();
const awaitingSearch = new Map<string, number>();
const MENU_TTL = 30 * 60 * 1000;
const SEARCH_TTL = 5 * 60 * 1000;

/** "2" typed after a menu → the id of its 2nd option (for phones that show the text fallback). */
export function menuNumber(phone: string, raw?: string): string | undefined {
  if (!raw || !/^\d{1,2}$/.test(raw.trim())) return undefined;
  const m = lastMenu.get(phone);
  return m && Date.now() - m.at < MENU_TTL ? m.ids[Number(raw.trim()) - 1] : undefined;
}

// ------------------------------------------------------------------ intent recognition

const MAIN_MENU_RE = /^(?:(?:main\s+)?menu|home|start|crm|open\s+crm|help|hi+|hello|hey|salam|assalam\s*o?\s*alaikum)$/i;
const DIRECTORY_RE = /^(?:please\s+)?(?:show|list|view|see|open|get)?\s*(?:me\s+)?(?:all\s+)?(?:(?:of\s+)?my\s+)?(?:the\s+)?(?:(active|inactive|paused|archived)\s+)?(?:clients?|profiles?|client\s+(?:list|profiles?|directory)|clients?\s+list)(?:\s+list)?\s*[.!?]*$/i;
const SEARCH_RE = /^(?:find|search)\s+(?:for\s+)?(?:a\s+)?client(?:s)?(?:\s+by\s+(?:name|phone)(?:\s+number)?)?\s*:?\s*(.*?)\s*[.!?]*$/i;
const PHONE_SEARCH_RE = /^(?:find|search)\s+(\+?[\d\s()-]{5,})$/i;

const PROFILE_RES = [
  /^(?:please\s+)?open\s+(?:the\s+)?(?:client\s+)?(?:profile\s+(?:of|for)\s+)?(.+?)(?:'s)?(?:\s+profile)?\s*[.!?]*$/i,
  /^(?:please\s+)?(?:show|view|see|display|get)\s+(?:me\s+)?(?:the\s+)?(?:client\s+)?(.+?)(?:'s|s')?\s+(?:client\s+)?profile\s*[.!?]*$/i,
  /^(?:please\s+)?(?:show|view|see|display|get)\s+(?:me\s+)?(?:the\s+)?(?:client\s+)?profile\s+(?:of|for)\s+(.+?)\s*[.!?]*$/i,
  /^(?:please\s+)?(?:show|view)\s+client\s+(.+?)\s*[.!?]*$/i,
  /^profile\s+(?:of\s+|for\s+)?(.+?)\s*[.!?]*$/i,
];
const NOT_A_NAME = /^(calendar|schedule|dashboard|bookings?|payments?|analytics|report|all|clients?|profiles?|list|menu|crm|main menu)$/i;

export const mainMenuIntent = (text: string) => MAIN_MENU_RE.test(text.trim().replace(/[.!?]+$/, ''));

export function directoryIntent(text: string): DirFilter | null {
  const m = text.trim().match(DIRECTORY_RE);
  if (!m) return null;
  return !m[1] ? 'all' : m[1].toLowerCase() === 'active' ? 'active' : 'inactive';
}

/** "Open Sadiq", "Show Sadiq profile", "View profile of Sadiq" → "Sadiq". */
export function profileIntent(text: string): string | null {
  const t = text.trim();
  if (t.length > 80 || t.includes('\n')) return null;
  for (const re of PROFILE_RES) {
    const m = t.match(re);
    const name = m?.[1]?.trim().replace(/^(?:client|profile)\s+/i, '');
    // "Open Adam's payments" asks for a record, not the profile: leave it to the AI.
    if (name && !NOT_A_NAME.test(name) && !/['’]s?\s+\S/.test(name)) return name;
  }
  return null;
}

/** "Find client Rahul" → "Rahul"; "find client by phone number" → "" (ask for it); "find 98765" → "98765". */
export function searchIntent(text: string): string | null {
  const t = text.trim();
  const phone = t.match(PHONE_SEARCH_RE);
  if (phone) return phone[1];
  const m = t.match(SEARCH_RE);
  return m ? m[1] : null;
}

// ------------------------------------------------------------------ lookups (always trainer-scoped)

type ClientRow = { id: string; full_name: string; aliases: string[]; status: string; phone: string | null };

async function trainerClients(trainerId: string): Promise<ClientRow[]> {
  return must(await db.from('clients').select('id, full_name, aliases, status, phone').eq('trainer_id', trainerId).is('deleted_at', null).order('full_name')) as ClientRow[];
}

/** Exact name, alias, short id, phone digits, first/last-name prefix; then fuzzy (trigram). */
export async function matchClients(trainerId: string, query: string): Promise<ClientRow[]> {
  const q = query.trim().toLowerCase().replace(/^#/, '');
  if (!q) return [];
  const all = await trainerClients(trainerId);
  const exact = all.filter((c) => c.full_name.toLowerCase() === q || c.aliases?.some((a) => a.toLowerCase() === q));
  if (exact.length) return exact;
  if (/^[0-9a-f]{8}$/.test(q)) {
    const byId = all.filter((c) => c.id.startsWith(q));
    if (byId.length) return byId;
  }
  const digits = q.replace(/\D/g, '');
  if (digits.length >= 5 && digits.length >= q.replace(/[\s+()-]/g, '').length) {
    return all.filter((c) => c.phone?.replace(/\D/g, '').includes(digits));
  }
  const words = q.split(/\s+/).filter(Boolean);
  const prefix = all.filter((c) => {
    const parts = c.full_name.toLowerCase().split(/\s+/);
    return words.every((w) => parts.some((p) => p.startsWith(w)));
  });
  if (prefix.length) return prefix;
  const fuzzy = (await db.rpc('find_client', { p_trainer_id: trainerId, p_query: query.trim() })).data as any[] | null;
  const ids = new Set((fuzzy ?? []).filter((f) => f.similarity >= 0.3).map((f) => f.client_id));
  return all.filter((c) => ids.has(c.id));
}

export async function owned(table: string, trainerId: string, id: string, select = '*') {
  if (!UUID_RE.test(id)) return null;
  let q = db.from(table).select(select).eq('trainer_id', trainerId).eq('id', id);
  if (table === 'clients') q = q.is('deleted_at', null);
  const { data } = await q.maybeSingle();
  return data as any | null;
}

const moneyByCurrency = (rows: { amount: any; currency: string }[]) => {
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.currency, (m.get(r.currency) ?? 0) + Number(r.amount));
  return [...m.entries()].map(([cur, v]) => fmtMoney(v, cur)).join(' + ');
};

// ------------------------------------------------------------------ sending helpers

/** Interactive list, or a numbered text menu if the provider/phone rejects interactive messages. */
export async function list(trainer: Trainer, phone: string, m: Parameters<typeof sendList>[1]): Promise<string> {
  const rows = m.sections.flatMap((s) => s.rows);
  lastMenu.set(phone, { ids: rows.map((r) => r.id), at: Date.now() });
  const summary = `${m.header ? `*${m.header}*\n` : ''}${m.body}`;
  try {
    await logOutbound(trainer.id, null, phone, summary, await sendList(phone, m));
  } catch (e) {
    console.warn('interactive list failed, sending text menu:', (e as Error).message);
    const text = `${summary}\n\n${rows.map((r, i) => `*${i + 1}.* ${r.title}${r.description ? ` _(${r.description})_` : ''}`).join('\n')}\n\nReply with a number.`;
    await logOutbound(trainer.id, null, phone, text, await sendText(phone, text));
  }
  return summary;
}

export async function buttons(trainer: Trainer, phone: string, body: string, btns: { id: string; title: string }[], header?: string, footer?: string) {
  lastMenu.set(phone, { ids: btns.map((b) => b.id), at: Date.now() });
  try {
    await logOutbound(trainer.id, null, phone, body, await sendButtons(phone, { header, body, footer, buttons: btns }));
  } catch (e) {
    console.warn('interactive buttons failed, sending text menu:', (e as Error).message);
    const text = `${header ? `*${header}*\n` : ''}${body}\n\n${btns.map((b, i) => `*${i + 1}.* ${b.title}`).join('\n')}\n\nReply with a number.`;
    await logOutbound(trainer.id, null, phone, text, await sendText(phone, text));
  }
  return body;
}

export async function text(trainer: Trainer, phone: string, body: string) {
  await logOutbound(trainer.id, null, phone, body, await sendText(phone, body));
  return body;
}

const BODY_MAX = 1024; // WhatsApp's limit for an interactive message body

/**
 * One message per operation when it fits: the content goes in the body of the
 * interactive message (header = title, footer = context). Longer content is sent as
 * text first, followed by a short interactive message with the prompt and buttons.
 */
export async function card(trainer: Trainer, phone: string, o: { header?: string; body: string; prompt?: string; footer?: string; buttons: { id: string; title: string }[] }) {
  const full = o.prompt ? `${o.body}\n\n${o.prompt}` : o.body;
  if (full.length <= BODY_MAX) return buttons(trainer, phone, full, o.buttons, o.header, o.footer);
  await text(trainer, phone, `${o.header ? `*${o.header}*\n` : ''}${o.body}`);
  return buttons(trainer, phone, o.prompt ?? 'What next?', o.buttons, undefined, o.footer);
}

/** Same as card(), with a list menu instead of buttons. */
export async function cardList(trainer: Trainer, phone: string, o: { header?: string; body: string; prompt: string; footer?: string; button: string; sections: Parameters<typeof sendList>[1]['sections'] }) {
  const full = `${o.body}\n\n${o.prompt}`;
  if (full.length <= BODY_MAX) return list(trainer, phone, { header: o.header, body: full, footer: o.footer, button: o.button, sections: o.sections });
  await text(trainer, phone, `${o.header ? `*${o.header}*\n` : ''}${o.body}`);
  return list(trainer, phone, { body: o.prompt, footer: o.footer, button: o.button, sections: o.sections });
}

export const B = {
  home: { id: 'cm_home', title: '🏠 Main menu' },
  clients: { id: 'cm_dir_open_all_0', title: '👥 Client list' },
  records: (cid: string) => ({ id: `cm_menu_${cid}`, title: 'Other records' }),
  open: (cid: string) => ({ id: `cm_open_${cid}`, title: 'Open client' }),
  payments: { id: 'cm_pays', title: '💳 Payments' },
  today: { id: 'cm_sched_0', title: "📅 Today's sessions" },
};

// ------------------------------------------------------------------ main menu

export async function sendMainMenu(trainer: Trainer, phone: string): Promise<string> {
  // Meta Cloud API with the CRM Flow configured: open the native Flow instead of list menus.
  if (flowsEnabled()) {
    await sendCrmFlow(trainer, phone);
    return 'Sent the Trainer CRM Flow.';
  }
  const tz = trainer.timezone;
  const now = DateTime.now().setZone(tz);
  const [clients, today, pending, paid] = await Promise.all([
    db.from('clients').select('status').eq('trainer_id', trainer.id).is('deleted_at', null),
    db.from('bookings').select('status').eq('trainer_id', trainer.id).gte('starts_at', now.startOf('day').toUTC().toISO()!).lte('starts_at', now.endOf('day').toUTC().toISO()!).neq('status', 'cancelled'),
    db.from('payments').select('amount, currency').eq('trainer_id', trainer.id).eq('status', 'pending'),
    db.from('payments').select('amount, currency').eq('trainer_id', trainer.id).eq('status', 'paid').gte('paid_at', now.startOf('month').toUTC().toISO()!),
  ]);
  const cl = (clients.data ?? []) as any[];
  const active = cl.filter((c) => c.status === 'active').length;
  const pend = (pending.data ?? []) as any[];
  const body = [
    `Good ${now.hour < 12 ? 'morning' : now.hour < 17 ? 'afternoon' : 'evening'}${trainer.full_name ? `, ${trainer.full_name.split(' ')[0]}` : ''} 👋`,
    '',
    `👥 Clients: *${cl.length}* (${active} active)`,
    `📅 Today: *${(today.data ?? []).length}* session${(today.data ?? []).length === 1 ? '' : 's'}`,
    `💰 ${now.toFormat('LLLL')}: *${moneyByCurrency((paid.data ?? []) as any[]) || '0'}* received`,
    `⏳ Pending: *${pend.length ? moneyByCurrency(pend) : 'nothing'}*${pend.length ? ` (${pend.length})` : ''}`,
    '',
    'Tap *Open menu* to manage your business.',
  ].join('\n');
  return list(trainer, phone, {
    header: 'Trainer CRM',
    body,
    footer: 'Tip: type "Open <name>" to jump to a client',
    button: 'Open menu',
    sections: [
      {
        title: 'Clients',
        rows: [
          { id: 'cm_dir_open_all_0', title: '👥 Client directory', description: 'All clients, active first' },
          { id: 'cm_search', title: '🔎 Search client', description: 'By name, phone number or client ID' },
          { id: 'cm_quick', title: '⚡ Quick actions', description: 'Add client, payment, booking, update, plan' },
        ],
      },
      {
        title: 'Manage',
        rows: [
          { id: 'cm_pays', title: '💳 Payments', description: 'Revenue, pending payments, reminders' },
          { id: 'cm_sched_0', title: "📅 Today's sessions", description: 'Schedule and attendance' },
          { id: 'cm_week', title: '🗓️ This week', description: 'Next 7 days of sessions' },
          { id: 'cm_wkm', title: '🏋️ Workouts & videos', description: 'Plans to approve, videos to review' },
          { id: 'cm_dietm', title: '🥗 Diet plans', description: 'Drafts and sent plans' },
          { id: 'cm_dir_prog_all_0', title: '📈 Progress reports', description: 'Pick a client' },
        ],
      },
    ],
  });
}

// ------------------------------------------------------------------ directory / client picker

export async function sendDirectory(
  trainer: Trainer,
  phone: string,
  opts: { action?: DirAction; filter?: DirFilter; page?: number; clients?: ClientRow[]; heading?: string } = {},
): Promise<string> {
  const { action = 'open', filter = 'all', page = 0, heading } = opts;
  let all = opts.clients ?? (await trainerClients(trainer.id));
  if (!opts.clients) {
    if (filter === 'active') all = all.filter((c) => c.status === 'active');
    if (filter === 'inactive') all = all.filter((c) => c.status !== 'active');
    all.sort((a, b) => Number(a.status !== 'active') - Number(b.status !== 'active') || a.full_name.localeCompare(b.full_name));
  }
  if (!all.length) {
    const body = filter === 'inactive' ? 'No inactive clients. 🎉' : filter === 'active' ? 'No active clients right now.' : "You don't have any clients yet. Say *Add client <name>* to create one.";
    return buttons(trainer, phone, body, [B.clients, B.home]);
  }
  const { data: bal } = await db.from('client_session_balance').select('client_id, sessions_remaining').eq('trainer_id', trainer.id);
  const left = new Map((bal ?? []).map((r: any) => [r.client_id, Number(r.sessions_remaining)]));

  const pages = Math.ceil(all.length / PAGE);
  const p = Math.min(Math.max(page, 0), pages - 1);
  const slice = all.slice(p * PAGE, p * PAGE + PAGE);
  const rows: ListRow[] = slice.map((c) => ({
    id: `cm_${action}_${c.id}`,
    title: c.full_name,
    description: `ID ${shortId(c.id)} · ${c.status === 'active' ? 'Active' : 'Inactive'} · ${left.get(c.id) ?? 0} sessions left`,
  }));
  const nav: ListRow[] = [];
  if (!opts.clients) {
    if (p > 0) nav.push({ id: `cm_dir_${action}_${filter}_${p - 1}`, title: '◀ Previous page', description: `Page ${p} of ${pages}` });
    if (p < pages - 1) nav.push({ id: `cm_dir_${action}_${filter}_${p + 1}`, title: 'Next page ▶', description: `Page ${p + 2} of ${pages}` });
  }
  if (!opts.clients && action === 'open') {
    nav.push(filter === 'inactive' ? { id: 'cm_dir_open_all_0', title: '👥 All clients' } : { id: 'cm_dir_open_inactive_0', title: '💤 Inactive clients', description: 'Paused and archived' });
  }
  if (rows.length + nav.length < 10) nav.push({ id: 'cm_home', title: '🏠 Main menu' });

  const active = all.filter((c) => c.status === 'active').length;
  const what = action === 'open' ? 'open their profile' : `see their ${SECTION_NAME[action]}`;
  const title = heading ?? (action === 'prog' ? 'Progress reports' : filter === 'inactive' ? 'Inactive clients' : filter === 'active' ? 'Active clients' : 'Client directory');
  return list(trainer, phone, {
    header: title,
    body: heading
      ? `Tap the right client to ${what}.`
      : `*${all.length}* client${all.length === 1 ? '' : 's'}${filter === 'all' ? ` (${active} active)` : ''}.${pages > 1 ? ` Page ${p + 1} of ${pages}.` : ''}\nTap *View clients* and choose one to ${what}.`,
    footer: 'Active first, then A–Z',
    button: 'View clients',
    sections: [{ title: pages > 1 ? `Clients ${p * PAGE + 1}–${p * PAGE + slice.length}` : 'Clients', rows }, { title: 'More', rows: nav }],
  });
}

// ------------------------------------------------------------------ search

async function runSearch(trainer: Trainer, phone: string, query: string): Promise<string> {
  const matches = await matchClients(trainer.id, query);
  if (matches.length === 1) {
    await sendProfile(trainer, phone, matches[0].id);
    return `Search "${query}" found ${matches[0].full_name}; opened their profile (client_id ${matches[0].id}).`;
  }
  if (matches.length > 1) {
    await sendDirectory(trainer, phone, { clients: matches.slice(0, PAGE), heading: `Results for "${query.slice(0, 30)}"` });
    return `Search "${query}" found: ${matches.map((m) => m.full_name).join(', ')}.`;
  }
  await buttons(trainer, phone, `No client matches *${query}*. Try part of the name, the phone number or the client ID.`, [{ id: 'cm_search', title: '🔎 Search again' }, B.clients, B.home]);
  return `Search "${query}" found nothing.`;
}

// ------------------------------------------------------------------ profile

async function workoutDays(clientId: string, trainerId: string, limitDays: number) {
  const { data } = await db.from('exercise_sets').select('performed_on, set_number, reps, weight_kg, exercises(name)')
    .eq('client_id', clientId).eq('trainer_id', trainerId).order('performed_on', { ascending: false }).order('set_number').limit(400);
  const days = new Map<string, any[]>();
  for (const r of (data ?? []) as any[]) days.set(r.performed_on, [...(days.get(r.performed_on) ?? []), r]);
  return [...days.entries()].slice(0, limitDays).map(([day, sets]) => {
    const byEx = new Map<string, any[]>();
    for (const s of sets) byEx.set(s.exercises?.name ?? 'Exercise', [...(byEx.get(s.exercises?.name ?? 'Exercise') ?? []), s]);
    const parts = [...byEx.entries()].map(([ex, ss]) => {
      const top = Math.max(...ss.map((s) => Number(s.weight_kg ?? 0)));
      return `${ex} ${ss.length}×(${ss.map((s) => s.reps ?? '?').join('/')})${top ? ` @ ${top} kg` : ''}`;
    });
    return { day, parts };
  });
}

async function dietPlans(trainerId: string, clientId: string | null, limit: number) {
  let q = db.from('diet_plans').select('id, client_id, title, content, status, sent_at, created_at, clients(full_name, phone)').eq('trainer_id', trainerId).order('created_at', { ascending: false }).limit(limit);
  if (clientId) q = q.eq('client_id', clientId);
  const r = await q;
  return r.error ? null : ((r.data ?? []) as any[]);
}
const DIET_SETUP = 'Diet plans need a one-time database update: run supabase/migrations/20261213000000_diet_plans.sql in the Supabase SQL editor.';

export async function sendProfile(trainer: Trainer, phone: string, clientId: string): Promise<string> {
  const c = await owned('clients', trainer.id, clientId);
  if (!c) return sendNotFound(trainer, phone);
  if (flowsEnabled()) {
    await sendCrmFlow(trainer, phone, { clientId: c.id, body: `*${c.full_name}* · ID ${shortId(c.id)}\nTap *Open profile* for details, records and actions.` });
    return `Sent ${c.full_name}'s profile Flow.`;
  }
  const tz = trainer.timezone;
  const now = new Date().toISOString();
  const T = trainer.id;
  const [bal, completed, payments, upcoming, goals, meas, analyses, wk, diets, prs] = await Promise.all([
    clientBalance(c.id),
    db.from('bookings').select('id', { count: 'exact', head: true }).eq('client_id', c.id).eq('trainer_id', T).eq('status', 'completed'),
    db.from('payments').select('amount, currency, status, paid_at, created_at').eq('client_id', c.id).eq('trainer_id', T).order('created_at', { ascending: false }).limit(50),
    db.from('bookings').select('starts_at, status').eq('client_id', c.id).eq('trainer_id', T).gte('starts_at', now).in('status', ['scheduled', 'confirmed']).order('starts_at').limit(3),
    db.from('goals').select('title, status').eq('client_id', c.id).eq('trainer_id', T).eq('status', 'active'),
    db.from('body_measurements').select('measured_on, weight_kg, body_fat_pct, measurements').eq('client_id', c.id).eq('trainer_id', T).order('measured_on', { ascending: false }).limit(20),
    db.from('video_analyses').select('created_at, overall_score, rep_count, reviewed_at, exercises:detected_exercise_id(name)').eq('client_id', c.id).eq('trainer_id', T).order('created_at', { ascending: false }).limit(2),
    workoutDays(c.id, T, 2),
    dietPlans(T, c.id, 1),
    db.from('personal_records').select('weight_kg', { count: 'exact', head: true }).eq('client_id', c.id),
  ]);

  const pays = (payments.data ?? []) as any[];
  const sum = (st: string) => moneyByCurrency(pays.filter((p) => p.status === st));
  const ms = (meas.data ?? []) as any[];
  const weightNow = ms.find((m) => m.weight_kg != null);
  const weightFirst = [...ms].reverse().find((m) => m.weight_kg != null);
  const heightRow = ms.find((m) => m.measurements?.height_cm ?? m.measurements?.height);
  const height = heightRow ? Number(heightRow.measurements.height_cm ?? heightRow.measurements.height) : null;

  const lines: string[] = [];
  lines.push(`📱 ${c.phone ?? '_no WhatsApp number_'}   🆔 *${shortId(c.id)}*`);
  lines.push(`${c.status === 'active' ? '🟢' : '⚪'} ${STATUS_LABEL[c.status] ?? c.status}${c.consent_given_at ? '' : ' · consent pending'}`);
  lines.push('');
  lines.push(`🎯 *Goal:* ${(goals.data ?? []).map((g: any) => g.title).join('; ') || '_not set_'}`);
  lines.push(`📏 *Height:* ${height ? `${height} cm` : '_not recorded_'}   ⚖️ *Weight:* ${weightNow ? `${Number(weightNow.weight_kg)} kg` : '_not recorded_'}`);
  if (c.experience_level || c.physical_limitations) lines.push(`🏋️ ${c.experience_level ?? ''}${c.physical_limitations ? `${c.experience_level ? ' · ' : ''}⚠️ ${c.physical_limitations}` : ''}`);
  lines.push('');
  lines.push('*Sessions*');
  lines.push(`Purchased ${bal.sessions_purchased} · Completed ${completed.count ?? bal.sessions_used} · Remaining *${bal.sessions_remaining}*`);
  lines.push('');
  lines.push('*Payments*');
  lines.push(pays.length ? `Paid ${sum('paid') || '0'}${sum('pending') ? ` · Pending *${sum('pending')}*` : ''}` : '_No payments yet_');
  for (const p of pays.slice(0, 2)) lines.push(`• ${fmtMoney(p.amount, p.currency)} ${p.status} (${fmtDate(p.paid_at ?? p.created_at, tz)})`);
  lines.push('');
  lines.push('*Upcoming bookings*');
  const up = (upcoming.data ?? []) as any[];
  lines.push(...(up.length ? up.map((b) => `• ${fmtDateTime(b.starts_at, tz)}`) : ['_None booked_']));
  lines.push('');
  lines.push('*Recent workouts*');
  lines.push(...(wk.length ? wk.map((w) => `• ${fmtDate(w.day, tz)}: ${w.parts.slice(0, 3).join(', ')}${w.parts.length > 3 ? '…' : ''}`) : ['_No sets logged_']));
  lines.push('');
  lines.push(`*Diet plan:* ${diets === null ? '_not set up yet_' : diets[0] ? `${diets[0].title} (${diets[0].status})` : '_none_'}`);
  const an = (analyses.data ?? []) as any[];
  lines.push(`*Video analysis:* ${an.length ? an.map((a) => `${a.exercises?.name ?? 'exercise'} ${a.overall_score != null ? `${Math.round(a.overall_score)}/100` : ''}${a.reviewed_at ? '' : ' (unreviewed)'}`).join(', ') : '_none yet_'}`);
  const progress = [
    weightNow && weightFirst && weightNow !== weightFirst ? `weight ${Number(weightFirst.weight_kg)} → ${Number(weightNow.weight_kg)} kg` : null,
    prs.count ? `${prs.count} personal record${prs.count === 1 ? '' : 's'}` : null,
  ].filter(Boolean);
  lines.push(`*Progress:* ${progress.join(' · ') || '_no data yet_'}`);

  const body = lines.join('\n');
  await sendProfileMenu(trainer, phone, c, body);
  return body;
}

/** The records menu; with `profile`, the profile card is the body of the same message when it fits. */
export async function sendProfileMenu(trainer: Trainer, phone: string, c: { id: string; full_name: string }, profile?: string) {
  return cardList(trainer, phone, {
    header: `👤 ${c.full_name}`,
    body: profile ?? `Records for *${c.full_name}*.`,
    prompt: 'Tap *Open records* for details or actions.',
    footer: `Client ID ${shortId(c.id)}`,
    button: 'Open records',
    sections: [
      {
        title: c.full_name,
        rows: [
          { id: `cm_wk_${c.id}`, title: '🏋️ Workout history', description: 'Logged sessions, sets and weights' },
          { id: `cm_pay_${c.id}`, title: '💳 Payment history', description: 'Payments, invoices, packages, balance' },
          { id: `cm_bk_${c.id}`, title: '📅 Bookings', description: 'Upcoming and recent sessions, attendance' },
          { id: `cm_prog_${c.id}`, title: '📈 Progress report', description: 'Weight, records, goals, technique' },
          { id: `cm_diet_${c.id}`, title: '🥗 Diet plan', description: 'Latest nutrition plan' },
          { id: `cm_vid_${c.id}`, title: '🎥 Video analysis', description: 'Exercise video scores and feedback' },
          { id: `cm_hist_${c.id}`, title: '🕘 Activity history', description: 'Everything that happened, newest first' },
          { id: `cm_act_${c.id}`, title: '⚡ Actions', description: 'Payment, booking, details, workout plan' },
        ],
      },
      { title: 'Navigate', rows: [{ id: 'cm_dir_open_all_0', title: '↩ Back to client list' }, { id: 'cm_home', title: '🏠 Main menu' }] },
    ],
  });
}

async function sendNotFound(trainer: Trainer, phone: string, name?: string) {
  const body = name ? `I couldn't find a client called *${name}*.` : "That record isn't in your account (it may have been deleted).";
  return buttons(trainer, phone, body, [{ id: 'cm_search', title: '🔎 Search client' }, B.clients, B.home]);
}

// ------------------------------------------------------------------ client record sections

async function clientSection(trainer: Trainer, phone: string, section: ClientSection, c: any): Promise<string> {
  const tz = trainer.timezone;
  const T = trainer.id;
  const head = (title: string) => `*${title} · ${c.full_name}*\n`;
  const defaultButtons = [B.records(c.id), B.clients, B.home];
  const footer = `${c.full_name} · ID ${shortId(c.id)}`;

  switch (section) {
    case 'wk': {
      const days = await workoutDays(c.id, T, 10);
      const { data: plans } = await db.from('workout_plans').select('id, title, status, created_at').eq('client_id', c.id).eq('trainer_id', T).order('created_at', { ascending: false }).limit(3);
      const body = days.length
        ? head('Workout history') + days.map((d) => `\n📅 *${fmtDate(d.day, tz)}*\n${d.parts.map((p) => `• ${p}`).join('\n')}`).join('\n')
        : `${head('Workout history')}_No workouts logged yet._ Log sets by typing e.g. "${c.full_name.split(' ')[0]} did squats 3x5 at 80kg".`;
      const pl = (plans ?? []) as any[];
      const draft = pl.find((p) => p.status === 'draft');
      await card(trainer, phone, { body: body + (pl.length ? `\n\n*Workout plans*\n${pl.map((p) => `• ${p.title} (${p.status})`).join('\n')}` : ''), footer, buttons: draft ? [{ id: `cm_plan_${draft.id}`, title: 'Review draft plan' }, B.records(c.id), B.home] : defaultButtons });
      return body;
    }
    case 'pay': {
      const [p, k, bal] = await Promise.all([
        db.from('payments').select('id, amount, currency, status, method, paid_at, due_on, created_at, invoices(invoice_number)').eq('client_id', c.id).eq('trainer_id', T).order('created_at', { ascending: false }).limit(15),
        db.from('session_packages').select('name, sessions_total, sessions_used, sessions_remaining, price, currency, status').eq('client_id', c.id).eq('trainer_id', T).order('created_at', { ascending: false }).limit(5),
        clientBalance(c.id),
      ]);
      const pays = (p.data ?? []) as any[];
      const pending = pays.filter((x) => x.status === 'pending');
      const out = [head('Payment history')];
      out.push(`Paid: *${moneyByCurrency(pays.filter((x) => x.status === 'paid')) || '0'}*  ·  Pending: *${moneyByCurrency(pending) || '0'}*\nSessions left: *${bal.sessions_remaining}* of ${bal.sessions_purchased}\n`);
      out.push(pays.length ? pays.map((x) => `• ${fmtDate(x.paid_at ?? x.created_at, tz)}: *${fmtMoney(x.amount, x.currency)}* ${x.status === 'pending' ? '⏳ pending' : x.status}${x.method ? ` (${x.method.replace('_', ' ')})` : ''}${x.invoices?.[0]?.invoice_number ? ` · ${x.invoices[0].invoice_number}` : ''}${x.status === 'pending' && x.due_on ? ` · due ${fmtDate(x.due_on, tz)}` : ''}`).join('\n') : '_No payments recorded._');
      const pk = (k.data ?? []) as any[];
      if (pk.length) out.push(`\n*Packages*\n${pk.map((x) => `• ${x.name ?? `${x.sessions_total}-session pack`}: ${x.sessions_used}/${x.sessions_total} used, ${x.sessions_remaining} left (${fmtMoney(x.price, x.currency)}, ${x.status})`).join('\n')}`);
      const body = out.join('\n');
      if (pending[0]) {
        await card(trainer, phone, { body, footer, prompt: `👉 Next pending: *${fmtMoney(pending[0].amount, pending[0].currency)}*${pending.length > 1 ? ` (+${pending.length - 1} more)` : ''}`, buttons: [
          { id: `cm_paid_${pending[0].id}`, title: '✅ Mark paid' },
          { id: `cm_rem_${pending[0].id}`, title: '📨 Send reminder' },
          B.records(c.id),
        ] });
      } else await card(trainer, phone, { body, footer, buttons: defaultButtons });
      return body;
    }
    case 'bk': {
      const nowIso = new Date().toISOString();
      const [up, past] = await Promise.all([
        db.from('bookings').select('id, starts_at, status, location').eq('client_id', c.id).eq('trainer_id', T).gte('starts_at', nowIso).in('status', ['scheduled', 'confirmed']).order('starts_at').limit(10),
        db.from('bookings').select('id, starts_at, status').eq('client_id', c.id).eq('trainer_id', T).lt('starts_at', nowIso).order('starts_at', { ascending: false }).limit(6),
      ]);
      const icon: Record<string, string> = { completed: '✅', cancelled: '❌', no_show: '⚠️ no-show', scheduled: '⏳ not marked', confirmed: '⏳ not marked' };
      const body = `${head('Bookings')}\n*Upcoming*\n${(up.data ?? []).map((b: any) => `• ${fmtDateTime(b.starts_at, tz)}${b.location ? ` · ${b.location}` : ''}`).join('\n') || '_None booked_'}\n\n*Recent*\n${(past.data ?? []).map((b: any) => `• ${fmtDateTime(b.starts_at, tz)} ${icon[b.status] ?? b.status}`).join('\n') || '_No past sessions_'}\n\nTo book, type e.g. "Book ${c.full_name.split(' ')[0]} tomorrow 5pm".`;
      const unmarked = ((past.data ?? []) as any[]).find((b) => ['scheduled', 'confirmed'].includes(b.status));
      await card(trainer, phone, { body, footer, prompt: unmarked ? `👉 ${fmtDateTime(unmarked.starts_at, tz)} isn't marked yet.` : undefined, buttons: unmarked ? [{ id: `cm_bkx_${unmarked.id}`, title: 'Mark attendance' }, B.records(c.id), B.home] : defaultButtons });
      return body;
    }
    case 'prog': {
      const [meas, prs, forms, goals, exs] = await Promise.all([
        db.from('body_measurements').select('measured_on, weight_kg, body_fat_pct, measurements').eq('client_id', c.id).eq('trainer_id', T).order('measured_on', { ascending: false }).limit(6),
        db.from('personal_records').select('exercise_id, weight_kg, reps, performed_on').eq('client_id', c.id),
        db.from('form_score_history').select('exercise_id, overall_score, created_at').eq('client_id', c.id).order('created_at').limit(30),
        db.from('goals').select('title, status, target_date').eq('client_id', c.id).eq('trainer_id', T),
        db.from('exercises').select('id, name'),
      ]);
      const name = new Map((exs.data ?? []).map((e: any) => [e.id, e.name]));
      const out = [head('Progress report')];
      const m = (meas.data ?? []) as any[];
      out.push(`*Body*\n${m.length ? m.map((x) => `• ${fmtDate(x.measured_on, tz)}: ${[x.weight_kg != null ? `${Number(x.weight_kg)} kg` : null, x.body_fat_pct != null ? `${Number(x.body_fat_pct)}% fat` : null, ...Object.entries(x.measurements ?? {}).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`)].filter(Boolean).join(', ')}`).join('\n') : '_No measurements yet_'}`);
      const pr = (prs.data ?? []) as any[];
      out.push(`\n*Personal records*\n${pr.length ? pr.slice(0, 8).map((x) => `• ${name.get(x.exercise_id) ?? 'Exercise'}: ${Number(x.weight_kg)} kg × ${x.reps} (${fmtDate(x.performed_on, tz)})`).join('\n') : '_None yet_'}`);
      const byEx = new Map<string, number[]>();
      for (const x of (forms.data ?? []) as any[]) byEx.set(x.exercise_id, [...(byEx.get(x.exercise_id) ?? []), Number(x.overall_score)]);
      if (byEx.size) out.push(`\n*Technique scores*\n${[...byEx.entries()].map(([id, s]) => `• ${name.get(id) ?? 'Exercise'}: ${s.length > 1 ? `${Math.round(s[0])} → ${Math.round(s[s.length - 1])}` : Math.round(s[0])}/100`).join('\n')}`);
      const g = (goals.data ?? []) as any[];
      out.push(`\n*Goals*\n${g.length ? g.map((x) => `• ${x.title} (${x.status}${x.target_date ? `, by ${fmtDate(x.target_date, tz)}` : ''})`).join('\n') : '_No goals set_'}`);
      const body = out.join('\n');
      await card(trainer, phone, { body, footer, buttons: defaultButtons });
      return body;
    }
    case 'diet': {
      const d = await dietPlans(T, c.id, 1);
      if (d === null) return card(trainer, phone, { body: `${head('Diet plan')}${DIET_SETUP}`, footer, buttons: defaultButtons });
      if (!d.length) return card(trainer, phone, { body: `${head('Diet plan')}_No diet plan yet._ Type "create a diet plan for ${c.full_name.split(' ')[0]}" to draft one.`, footer, buttons: defaultButtons });
      return showDiet(trainer, phone, d[0]);
    }
    case 'vid': {
      const { data } = await db.from('video_analyses').select('created_at, overall_score, rep_count, coaching_feedback, reviewed_at, exercises:detected_exercise_id(name)').eq('client_id', c.id).eq('trainer_id', T).order('created_at', { ascending: false }).limit(5);
      const a = (data ?? []) as any[];
      const body = a.length
        ? head('Video analysis') + a.map((x) => `\n🎥 *${x.exercises?.name ?? 'Exercise'}* · ${fmtDate(x.created_at, tz)}\nScore ${x.overall_score != null ? `${Math.round(x.overall_score)}/100` : 'n/a'}${x.rep_count != null ? ` · ${x.rep_count} reps` : ''}${x.reviewed_at ? ' · reviewed' : ' · _awaiting your review_'}${x.coaching_feedback ? `\n${String(x.coaching_feedback).slice(0, 300)}` : ''}`).join('\n') + '\n\n_Scores are automatic estimates; review before sharing._'
        : `${head('Video analysis')}_No analysed videos yet._ Forward a client's exercise video here with their name.`;
      await card(trainer, phone, { body, footer, buttons: defaultButtons });
      return body;
    }
    case 'hist': {
      const [bk, pay, notes, msgs, meas] = await Promise.all([
        db.from('bookings').select('starts_at, status').eq('client_id', c.id).eq('trainer_id', T).lte('starts_at', new Date().toISOString()).order('starts_at', { ascending: false }).limit(8),
        db.from('payments').select('amount, currency, status, paid_at, created_at').eq('client_id', c.id).eq('trainer_id', T).order('created_at', { ascending: false }).limit(6),
        db.from('trainer_notes').select('body, created_at').eq('client_id', c.id).eq('trainer_id', T).order('created_at', { ascending: false }).limit(6),
        db.from('whatsapp_messages').select('direction, body, transcript, sent_at').eq('client_id', c.id).eq('trainer_id', T).eq('direction', 'inbound').order('sent_at', { ascending: false }).limit(5),
        db.from('body_measurements').select('measured_on, weight_kg').eq('client_id', c.id).eq('trainer_id', T).order('measured_on', { ascending: false }).limit(3),
      ]);
      const ev: { at: string; line: string }[] = [];
      const st: Record<string, string> = { completed: '✅ session completed', no_show: '⚠️ no-show', cancelled: '❌ session cancelled', scheduled: '⏳ session (not marked)', confirmed: '⏳ session (not marked)' };
      for (const b of (bk.data ?? []) as any[]) ev.push({ at: b.starts_at, line: st[b.status] ?? b.status });
      for (const p of (pay.data ?? []) as any[]) ev.push({ at: p.paid_at ?? p.created_at, line: `💳 ${fmtMoney(p.amount, p.currency)} ${p.status}` });
      for (const n of (notes.data ?? []) as any[]) ev.push({ at: n.created_at, line: `📝 ${String(n.body).slice(0, 90)}` });
      for (const m of (msgs.data ?? []) as any[]) ev.push({ at: m.sent_at, line: `💬 "${String(m.transcript ?? m.body ?? '[media]').slice(0, 80)}"` });
      for (const m of (meas.data ?? []) as any[]) if (m.weight_kg != null) ev.push({ at: m.measured_on, line: `⚖️ ${Number(m.weight_kg)} kg` });
      ev.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
      const body = `${head('Activity history')}${ev.length ? `\n${ev.slice(0, 20).map((e) => `• ${fmtDate(e.at, tz)}: ${e.line}`).join('\n')}` : '_Nothing yet._'}`;
      await card(trainer, phone, { body, footer, buttons: defaultButtons });
      return body;
    }
    default:
      return '';
  }
}

async function showDiet(trainer: Trainer, phone: string, p: any) {
  const tz = trainer.timezone;
  const who = p.clients?.full_name ?? 'client';
  const body = `*Diet plan · ${who}*\n*${p.title}* (${p.status}${p.sent_at ? `, sent ${fmtDate(p.sent_at, tz)}` : ''})\n\n${String(p.content).slice(0, 3000)}`;
  const btns = p.status === 'sent' ? [B.records(p.client_id), { id: 'cm_dietm', title: '🥗 All diet plans' }, B.home] : [{ id: `cm_dsend_${p.id}`, title: '📤 Send to client' }, B.records(p.client_id), B.home];
  await card(trainer, phone, { body, prompt: p.status === 'sent' ? '✅ Already sent to the client.' : `👉 Send this plan to *${who}*? To change it first, type your edits.`, buttons: btns });
  return body;
}

// ------------------------------------------------------------------ management screens

async function paymentsOverview(trainer: Trainer, phone: string) {
  const tz = trainer.timezone;
  const now = DateTime.now().setZone(tz);
  const [pending, month, last] = await Promise.all([
    db.from('payments').select('id, amount, currency, due_on, created_at, clients(full_name)').eq('trainer_id', trainer.id).eq('status', 'pending').order('due_on', { ascending: true, nullsFirst: false }).limit(20),
    db.from('payments').select('amount, currency').eq('trainer_id', trainer.id).eq('status', 'paid').gte('paid_at', now.startOf('month').toUTC().toISO()!),
    db.from('payments').select('amount, currency, paid_at, clients(full_name)').eq('trainer_id', trainer.id).eq('status', 'paid').order('paid_at', { ascending: false }).limit(5),
  ]);
  const pend = (pending.data ?? []) as any[];
  const body = [
    `💰 Received in ${now.toFormat('LLLL')}: *${moneyByCurrency((month.data ?? []) as any[]) || '0'}*`,
    `⏳ Pending: *${moneyByCurrency(pend) || 'nothing'}*${pend.length ? ` from ${new Set(pend.map((p) => p.clients?.full_name)).size} client(s)` : ''}`,
    '',
    '*Latest payments*',
    ...(((last.data ?? []) as any[]).map((p) => `• ${fmtDate(p.paid_at, tz)}: ${p.clients?.full_name} ${fmtMoney(p.amount, p.currency)}`)),
    ...(last.data?.length ? [] : ['_None yet_']),
    '',
    'To record a new payment, type e.g. "Sadiq paid 500 USD cash for 10 sessions".',
  ].join('\n');
  if (!pend.length) return buttons(trainer, phone, body, [B.clients, B.today, B.home], 'Payments');
  const overdue = (p: any) => p.due_on && p.due_on < now.toISODate()!;
  return list(trainer, phone, {
    header: 'Payments',
    body: `${body}\n\nTap *Pending payments* to mark one paid or send a reminder.`,
    button: 'Pending payments',
    sections: [
      { title: 'Pending', rows: pend.slice(0, 9).map((p) => ({ id: `cm_payx_${p.id}`, title: p.clients?.full_name ?? 'Client', description: `${fmtMoney(p.amount, p.currency)}${p.due_on ? ` · ${overdue(p) ? 'OVERDUE ' : 'due '}${fmtDate(p.due_on, tz)}` : ''}` })) },
      { title: 'Navigate', rows: [{ id: 'cm_home', title: '🏠 Main menu' }] },
    ],
  });
}

async function paymentDetail(trainer: Trainer, phone: string, p: any) {
  const tz = trainer.timezone;
  const who = p.clients?.full_name ?? 'Client';
  if (p.status !== 'pending') {
    return buttons(trainer, phone, `*${who}* · ${fmtMoney(p.amount, p.currency)} is already *${p.status}*${p.paid_at ? ` (${fmtDate(p.paid_at, tz)})` : ''}.`, [B.payments, B.open(p.client_id), B.home]);
  }
  return buttons(trainer, phone, `*${who}* owes *${fmtMoney(p.amount, p.currency)}*${p.due_on ? `, due ${fmtDate(p.due_on, tz)}` : ''}.${p.notes ? `\n_${p.notes}_` : ''}`, [
    { id: `cm_paid_${p.id}`, title: '✅ Mark paid' },
    { id: `cm_rem_${p.id}`, title: '📨 Send reminder' },
    B.open(p.client_id),
  ], 'Pending payment');
}

async function schedule(trainer: Trainer, phone: string, fromOffset: number, days: number) {
  const tz = trainer.timezone;
  const from = DateTime.now().setZone(tz).plus({ days: fromOffset }).startOf('day');
  const to = from.plus({ days: days - 1 }).endOf('day');
  const { data } = await db.from('bookings').select('id, starts_at, status, client_id, clients(full_name)').eq('trainer_id', trainer.id)
    .gte('starts_at', from.toUTC().toISO()!).lte('starts_at', to.toUTC().toISO()!).neq('status', 'cancelled').order('starts_at');
  const bks = (data ?? []) as any[];
  const icon: Record<string, string> = { completed: '✅', no_show: '⚠️', scheduled: '⏳', confirmed: '⏳' };
  const label = days > 1 ? 'Next 7 days' : fromOffset === 0 ? `Today, ${from.toFormat('ccc d LLL')}` : fromOffset === 1 ? `Tomorrow, ${from.toFormat('ccc d LLL')}` : from.toFormat('ccc d LLL');
  let body: string;
  if (!bks.length) body = `No sessions ${days > 1 ? 'in the next 7 days' : fromOffset === 0 ? 'today' : 'that day'}.`;
  else if (days > 1) {
    const byDay = new Map<string, any[]>();
    for (const b of bks) {
      const d = DateTime.fromISO(b.starts_at).setZone(tz).toFormat('cccc d LLL');
      byDay.set(d, [...(byDay.get(d) ?? []), b]);
    }
    body = [...byDay.entries()].map(([d, list]) => `*${d}*\n${list.map((b) => `• ${fmtTime(b.starts_at, tz)} ${b.clients?.full_name} ${icon[b.status] ?? ''}`).join('\n')}`).join('\n\n');
  } else body = bks.map((b) => `• ${fmtTime(b.starts_at, tz)}  *${b.clients?.full_name}* ${icon[b.status] ?? ''}`).join('\n');
  body += '\n\nTo book, type e.g. "Book Sadiq Friday 6pm".';

  const open = bks.filter((b) => ['scheduled', 'confirmed'].includes(b.status));
  const navRows: ListRow[] = days > 1 ? [{ id: 'cm_sched_0', title: "📅 Today's sessions" }] : [fromOffset === 0 ? { id: 'cm_sched_1', title: '➡️ Tomorrow' } : { id: 'cm_sched_0', title: '📅 Today' }, { id: 'cm_week', title: '🗓️ This week' }];
  if (!open.length) {
    return buttons(trainer, phone, body, [...navRows.map((r) => ({ id: r.id, title: r.title })), B.home].slice(0, 3), label);
  }
  return list(trainer, phone, {
    header: label,
    body: `${body}\n\nTap *Sessions* to mark attendance.`,
    button: 'Sessions',
    sections: [
      { title: 'Mark attendance', rows: open.slice(0, 10 - navRows.length - 1).map((b) => ({ id: `cm_bkx_${b.id}`, title: b.clients?.full_name ?? 'Client', description: fmtDateTime(b.starts_at, tz) })) },
      { title: 'Navigate', rows: [...navRows, { id: 'cm_home', title: '🏠 Main menu' }] },
    ],
  });
}

async function bookingDetail(trainer: Trainer, phone: string, b: any) {
  const who = b.clients?.full_name ?? 'Client';
  if (!['scheduled', 'confirmed'].includes(b.status)) {
    return buttons(trainer, phone, `*${who}* · ${fmtDateTime(b.starts_at, trainer.timezone)} is already marked *${b.status.replace('_', '-')}*.`, [B.today, B.open(b.client_id), B.home]);
  }
  return buttons(trainer, phone, `*${who}*\n${fmtDateTime(b.starts_at, trainer.timezone)}\n\nHow did the session go?`, [
    { id: `cm_done_${b.id}`, title: '✅ Attended' },
    { id: `cm_noshow_${b.id}`, title: '⚠️ No-show' },
    B.open(b.client_id),
  ], 'Attendance');
}

async function workoutsOverview(trainer: Trainer, phone: string) {
  const tz = trainer.timezone;
  const since = DateTime.now().setZone(tz).minus({ days: 7 }).toISODate()!;
  const [sets, plans, vids] = await Promise.all([
    db.from('exercise_sets').select('client_id, performed_on, clients(full_name)').eq('trainer_id', trainer.id).gte('performed_on', since),
    db.from('workout_plans').select('id, title, client_id, created_at, clients(full_name)').eq('trainer_id', trainer.id).eq('status', 'draft').order('created_at', { ascending: false }).limit(5),
    db.from('video_analyses').select('id, client_id, overall_score, created_at, clients(full_name), exercises:detected_exercise_id(name)').eq('trainer_id', trainer.id).is('reviewed_at', null).order('created_at', { ascending: false }).limit(4),
  ]);
  const per = new Map<string, { name: string; days: Set<string>; sets: number }>();
  for (const s of (sets.data ?? []) as any[]) {
    const e = per.get(s.client_id) ?? { name: s.clients?.full_name, days: new Set<string>(), sets: 0 };
    e.days.add(s.performed_on);
    e.sets++;
    per.set(s.client_id, e);
  }
  const pl = (plans.data ?? []) as any[];
  const vd = (vids.data ?? []) as any[];
  const body = [
    '*Last 7 days*',
    ...(per.size ? [...per.values()].map((e) => `• ${e.name}: ${e.days.size} workout${e.days.size === 1 ? '' : 's'}, ${e.sets} sets`) : ['_No sets logged this week_']),
    '',
    `📝 Draft plans to approve: *${pl.length}*`,
    `🎥 Videos awaiting review: *${vd.length}*`,
    '',
    'To create a plan, type e.g. "Make a 4-week strength plan for Sadiq".',
  ].join('\n');
  const rows: ListRow[] = [
    ...pl.map((p) => ({ id: `cm_plan_${p.id}`, title: `📝 ${p.clients?.full_name ?? 'Client'}`, description: `Draft: ${p.title}` })),
    ...vd.map((v) => ({ id: `cm_vid_${v.client_id}`, title: `🎥 ${v.clients?.full_name ?? 'Client'}`, description: `${v.exercises?.name ?? 'Video'}${v.overall_score != null ? ` · ${Math.round(v.overall_score)}/100` : ''} · review` })),
  ].slice(0, 8);
  return list(trainer, phone, {
    header: 'Workouts & videos',
    body,
    button: 'Open',
    sections: [
      ...(rows.length ? [{ title: 'Needs your attention', rows }] : []),
      { title: 'Browse', rows: [{ id: 'cm_dir_wk_all_0', title: '🏋️ Client workout history', description: 'Pick a client' }, { id: 'cm_home', title: '🏠 Main menu' }] },
    ],
  });
}

export async function planDetail(trainer: Trainer, phone: string, planId: string) {
  const plan = await loadPlan(trainer.id, planId).catch(() => null);
  if (!plan) return sendNotFound(trainer, phone);
  const c = await owned('clients', trainer.id, plan.client_id, 'id, full_name, phone');
  const body = `*Workout plan · ${c?.full_name ?? 'client'}* (${plan.status})\n\n${formatPlan(plan)}`.slice(0, 3800);
  if (plan.status === 'draft' || plan.status === 'approved') {
    await card(trainer, phone, { body, prompt: c?.phone ? `👉 Approve and send to *${c.full_name}*? To change it, type your edits (e.g. "swap squats for leg press").` : `👉 *${c?.full_name}* has no WhatsApp number, so the plan can only be approved.`, buttons: [
      { id: `cm_plansend_${plan.id}`, title: c?.phone ? '📤 Approve & send' : '✅ Approve' },
      B.open(plan.client_id),
      B.home,
    ] });
  } else await card(trainer, phone, { body, prompt: '✅ This plan has already been sent.', buttons: [B.open(plan.client_id), { id: 'cm_wkm', title: '🏋️ Workouts' }, B.home] });
  return body;
}

async function dietOverview(trainer: Trainer, phone: string) {
  const plans = await dietPlans(trainer.id, null, 9);
  if (plans === null) return buttons(trainer, phone, DIET_SETUP, [B.home]);
  const drafts = plans.filter((p) => p.status !== 'sent');
  const body = `*Diet plans*\nDrafts not sent yet: *${drafts.length}*\nRecent plans: ${plans.length}\n\nTo create one, type e.g. "Create a diet plan for Sadiq, 2200 kcal, vegetarian".`;
  if (!plans.length) return buttons(trainer, phone, body, [{ id: 'cm_dir_diet_all_0', title: '👥 Pick a client' }, B.home]);
  return list(trainer, phone, {
    header: 'Diet plans',
    body,
    button: 'View plans',
    sections: [
      { title: 'Latest', rows: [...drafts, ...plans.filter((p) => p.status === 'sent')].slice(0, 9).map((p) => ({ id: `cm_dietx_${p.id}`, title: p.clients?.full_name ?? 'Client', description: `${p.status === 'sent' ? '✅ sent' : '📝 draft'} · ${p.title}` })) },
      { title: 'Navigate', rows: [{ id: 'cm_home', title: '🏠 Main menu' }] },
    ],
  });
}

// ------------------------------------------------------------------ quick actions (guided forms, see forms.ts)

export async function sendQuickActions(trainer: Trainer, phone: string, c?: { id: string; full_name: string }) {
  const suffix = c ? `_${c.id}` : '';
  return list(trainer, phone, {
    header: c ? `⚡ Actions · ${c.full_name}` : '⚡ Quick actions',
    body: c ? `What would you like to do for *${c.full_name}*?` : 'Pick an action. I\'ll ask for the details step by step, with a summary to confirm before anything is saved.',
    footer: 'Type CANCEL at any step to stop',
    button: 'Choose action',
    sections: [
      {
        title: 'Actions',
        rows: [
          ...(c ? [] : [{ id: 'fm_start_client', title: '➕ Add new client', description: 'Name, number, package and payment' }]),
          { id: `fm_start_payment${suffix}`, title: '💳 Record payment', description: 'Paid or pending, with sessions' },
          { id: `fm_start_booking${suffix}`, title: '📅 Book session', description: 'Pick a day and a free slot' },
          { id: `fm_start_update${suffix}`, title: '✏️ Update details', description: 'Phone, email, status, height & weight…' },
          { id: `fm_start_plan${suffix}`, title: '🏋️ Create workout plan', description: 'AI draft for you to approve' },
        ],
      },
      { title: 'Navigate', rows: [...(c ? [{ id: `cm_open_${c.id}`, title: '↩ Back to profile' }] : []), { id: 'cm_home', title: '🏠 Main menu' }] },
    ],
  });
}

// ------------------------------------------------------------------ actions

async function markPaid(trainer: Trainer, phone: string, p: any) {
  if (p.status !== 'pending') return paymentDetail(trainer, phone, p);
  const r = await runTool(trainer, phone, 'mark_payment_paid', { client: p.client_id, payment_id: p.id });
  if (r?.error) return buttons(trainer, phone, `⚠️ ${r.error}`, [B.payments, B.home]);
  return buttons(trainer, phone, `✅ *${fmtMoney(p.amount, p.currency)}* from *${p.clients?.full_name}* marked as paid. The invoice is issued automatically within a minute.`, [B.payments, B.open(p.client_id), B.home]);
}

async function paymentReminder(trainer: Trainer, phone: string, p: any) {
  if (p.status !== 'pending') return paymentDetail(trainer, phone, p);
  const c = await owned('clients', trainer.id, p.client_id, 'id, full_name, phone');
  if (!c?.phone) return buttons(trainer, phone, `*${c?.full_name ?? 'This client'}* has no WhatsApp number, so I can't send a reminder. Add it by typing e.g. "${c?.full_name?.split(' ')[0] ?? 'Client'}'s number is +91…".`, [B.open(p.client_id), B.home]);
  const msg = `Hi ${c.full_name.split(' ')[0]}, a friendly reminder from ${trainer.full_name ?? 'your trainer'}: your payment of *${fmtMoney(p.amount, p.currency)}*${p.due_on ? ` (due ${fmtDate(p.due_on, trainer.timezone)})` : ''} is still pending.${p.stripe_checkout_url ? `\nPay by card: ${p.stripe_checkout_url}` : ''}\nThank you! 🙏`;
  await logOutbound(trainer.id, c.id, c.phone, msg, await sendTextOrTemplate(c.phone, msg));
  return buttons(trainer, phone, `📨 Reminder sent to *${c.full_name}*:\n\n${msg}`, [B.payments, B.open(c.id), B.home]);
}

async function markAttendance(trainer: Trainer, phone: string, b: any, attended: boolean) {
  if (!['scheduled', 'confirmed'].includes(b.status)) return bookingDetail(trainer, phone, b);
  const r = await runTool(trainer, phone, 'mark_attendance', { booking_id: b.id, attended });
  if (r?.error) return buttons(trainer, phone, `⚠️ ${r.error}`, [B.today, B.home]);
  const who = b.clients?.full_name ?? 'Client';
  return buttons(trainer, phone, `${attended ? '✅' : '⚠️'} *${who}*'s session on ${fmtDateTime(b.starts_at, trainer.timezone)} marked *${attended ? 'attended' : 'no-show'}*. ${r.sessions_remaining} session${r.sessions_remaining === 1 ? '' : 's'} left.${r.note ? `\n${r.note}` : ''}${attended ? '\nThe session summary is written automatically.' : ''}`, [B.today, B.open(b.client_id), B.home]);
}

async function sendPlan(trainer: Trainer, phone: string, planId: string) {
  const plan = await owned('workout_plans', trainer.id, planId, 'id, client_id, status, title');
  if (!plan) return sendNotFound(trainer, phone);
  if (plan.status === 'sent') return buttons(trainer, phone, `"${plan.title}" was already sent.`, [B.open(plan.client_id), B.home]);
  const r = await runTool(trainer, phone, 'approve_and_send_plan', { plan_id: plan.id, send: true });
  return buttons(trainer, phone, r?.sent ? `✅ "${plan.title}" approved and sent.` : `✅ "${plan.title}" approved.${r?.reason ? ` Not sent: ${r.reason}` : ''}`, [B.open(plan.client_id), { id: 'cm_wkm', title: '🏋️ Workouts' }, B.home]);
}

async function sendDiet(trainer: Trainer, phone: string, dietId: string) {
  const d = await owned('diet_plans', trainer.id, dietId, 'id, client_id, status, title');
  if (!d) return sendNotFound(trainer, phone);
  if (d.status === 'sent') return buttons(trainer, phone, `"${d.title}" was already sent.`, [B.open(d.client_id), { id: 'cm_dietm', title: '🥗 Diet plans' }, B.home]);
  const r = await runTool(trainer, phone, 'send_diet_plan', { client: d.client_id, diet_plan_id: d.id });
  return buttons(trainer, phone, r?.sent ? `✅ "${d.title}" sent to *${r.client}*.` : `⚠️ ${r?.error ?? 'Could not send.'}`, [B.open(d.client_id), { id: 'cm_dietm', title: '🥗 Diet plans' }, B.home]);
}

// ------------------------------------------------------------------ entry points

/** Routes a menu id. Returns a short note for conversation memory, or null if it isn't ours. */
async function route(trainer: Trainer, phone: string, id: string): Promise<string | null> {
  const [prefix, verb, ...args] = id.split('_');
  if (prefix !== 'cm' || !verb) return null;
  const T = trainer.id;

  switch (verb) {
    case 'home':
      await sendMainMenu(trainer, phone);
      return 'Showed the main menu.';
    case 'quick':
      await sendQuickActions(trainer, phone);
      return 'Showed quick actions.';
    case 'act': {
      const c = await owned('clients', T, args[0], 'id, full_name');
      if (!c) return sendNotFound(trainer, phone);
      await sendQuickActions(trainer, phone, c);
      return `Showed actions for ${c.full_name} (client_id ${c.id}).`;
    }
    case 'dir': {
      // cm_dir_<page> (older messages) or cm_dir_<action>_<filter>_<page>
      const [a1, a2, a3] = args;
      const legacy = /^\d+$/.test(a1 ?? '');
      const action = (legacy ? 'open' : a1) as DirAction;
      const filter = (legacy ? 'all' : a2) as DirFilter;
      if (!['open', 'wk', 'pay', 'bk', 'prog', 'diet', 'vid', 'hist'].includes(action) || !['all', 'active', 'inactive'].includes(filter)) return null;
      await sendDirectory(trainer, phone, { action, filter, page: Number(legacy ? a1 : a3) || 0 });
      return `Showed the client list (${filter}${action !== 'open' ? `, picking for ${SECTION_NAME[action]}` : ''}).`;
    }
    case 'search':
      awaitingSearch.set(phone, Date.now());
      await text(trainer, phone, '🔎 Type a client name, phone number or client ID.');
      return 'Asked the trainer what to search for.';
    case 'pays':
      await paymentsOverview(trainer, phone);
      return 'Showed the payments overview.';
    case 'sched':
      await schedule(trainer, phone, Number(args[0]) || 0, 1);
      return `Showed the schedule for ${Number(args[0]) === 1 ? 'tomorrow' : 'today'}.`;
    case 'week':
      await schedule(trainer, phone, 0, 7);
      return 'Showed the schedule for the next 7 days.';
    case 'wkm':
      await workoutsOverview(trainer, phone);
      return 'Showed workouts & videos overview.';
    case 'dietm':
      await dietOverview(trainer, phone);
      return 'Showed the diet plans overview.';
    case 'plan':
      await planDetail(trainer, phone, args[0]);
      return `Showed workout plan ${args[0]}.`;
    case 'plansend':
      await sendPlan(trainer, phone, args[0]);
      return `Approved/sent workout plan ${args[0]}.`;
    case 'dietx': {
      const d = await owned('diet_plans', T, args[0], 'id, client_id, title, content, status, sent_at, clients(full_name, phone)');
      if (!d) return sendNotFound(trainer, phone);
      await showDiet(trainer, phone, d);
      return `Showed ${d.clients?.full_name}'s diet plan "${d.title}" (client_id ${d.client_id}, diet_plan_id ${d.id}).`;
    }
    case 'dsend':
      await sendDiet(trainer, phone, args[0]);
      return `Sent diet plan ${args[0]}.`;
    case 'payx':
    case 'paid':
    case 'rem': {
      const p = await owned('payments', T, args[0], '*, clients(full_name)');
      if (!p) return sendNotFound(trainer, phone);
      if (verb === 'payx') await paymentDetail(trainer, phone, p);
      else if (verb === 'paid') await markPaid(trainer, phone, p);
      else await paymentReminder(trainer, phone, p);
      return `${verb === 'payx' ? 'Showed' : verb === 'paid' ? 'Marked paid' : 'Sent a reminder for'} ${p.clients?.full_name}'s payment of ${fmtMoney(p.amount, p.currency)} (client_id ${p.client_id}).`;
    }
    case 'bkx':
    case 'done':
    case 'noshow': {
      const b = await owned('bookings', T, args[0], '*, clients(full_name)');
      if (!b) return sendNotFound(trainer, phone);
      if (verb === 'bkx') await bookingDetail(trainer, phone, b);
      else await markAttendance(trainer, phone, b, verb === 'done');
      return `${verb === 'bkx' ? 'Showed' : verb === 'done' ? 'Marked attended:' : 'Marked no-show:'} ${b.clients?.full_name}'s session ${fmtDateTime(b.starts_at, trainer.timezone)} (client_id ${b.client_id}).`;
    }
  }

  if (CLIENT_SECTIONS.has(verb as ClientSection)) {
    const c = await owned('clients', T, args[0]);
    if (!c) {
      await sendNotFound(trainer, phone);
      return 'That client was not found.';
    }
    if (verb === 'open') {
      await sendProfile(trainer, phone, c.id);
      return `Opened the profile of ${c.full_name} (client_id ${c.id}). "They/them/this client" now refers to ${c.full_name}.`;
    }
    if (verb === 'menu') {
      await sendProfileMenu(trainer, phone, c);
      return `Showed the record menu for ${c.full_name} (client_id ${c.id}).`;
    }
    await clientSection(trainer, phone, verb as ClientSection, c);
    return `Showed ${c.full_name}'s ${SECTION_NAME[verb]} (client_id ${c.id}). "They/them/this client" refers to ${c.full_name}.`;
  }
  return null;
}

/**
 * Handles a trainer message without the AI when it is a menu tap, a menu number, a
 * search, or a menu / client-list / "open <client>" request. Returns a short note of
 * what was shown (for conversation memory), or null to let the AI handle the message.
 */
export async function handleTrainerMenu(trainer: Trainer, phone: string, msg: { text?: string; replyId?: string }): Promise<string | null> {
  let id = msg.replyId;
  const raw = (msg.text ?? '').trim();

  if (!id) id = menuNumber(phone, raw);
  if (id) {
    awaitingSearch.delete(phone);
    const shown = await route(trainer, phone, id);
    if (shown) return shown;
  }
  if (!raw) return null;

  const searching = awaitingSearch.get(phone);
  if (searching) {
    awaitingSearch.delete(phone);
    if (Date.now() - searching < SEARCH_TTL && raw.length <= 60 && !mainMenuIntent(raw)) return runSearch(trainer, phone, raw);
  }
  if (mainMenuIntent(raw)) {
    await sendMainMenu(trainer, phone);
    return 'Showed the main menu.';
  }
  const filter = directoryIntent(raw);
  if (filter) {
    await sendDirectory(trainer, phone, { filter });
    return `Showed the client list (${filter}).`;
  }
  const q = searchIntent(raw);
  if (q !== null) {
    if (q) return runSearch(trainer, phone, q);
    return route(trainer, phone, 'cm_search');
  }
  const name = profileIntent(raw);
  if (name) return openByName(trainer, phone, name, /\b(profile|client)\b/i.test(raw));
  return null;
}

/** Opens the profile for a name; asks the trainer to pick when several clients match. */
export async function openByName(trainer: Trainer, phone: string, name: string, explicit = true): Promise<string | null> {
  const matches = await matchClients(trainer.id, name);
  if (matches.length === 1) {
    await sendProfile(trainer, phone, matches[0].id);
    return `Opened the profile of ${matches[0].full_name} (client_id ${matches[0].id}). "They/them/this client" now refers to ${matches[0].full_name}.`;
  }
  if (matches.length > 1) {
    await sendDirectory(trainer, phone, { clients: matches.slice(0, PAGE), heading: `Which ${name}?` });
    return `Asked which client "${name}" means: ${matches.map((m) => m.full_name).join(', ')}.`;
  }
  // "Open Adam's payments" isn't a profile request: let the AI handle it.
  if (!explicit) return null;
  await sendNotFound(trainer, phone, name);
  return `No client called "${name}".`;
}
