import { DateTime } from 'luxon';
import { db } from './clients.js';
import { availableSlots } from './services.js';
import { fmtMoney } from './time.js';
import { B, buttons, list, matchClients, owned, planDetail, runTool, shortId, text } from './clientMenu.js';
import { type Details, extractDetails, parseAddClient, yesNo } from './smartText.js';

/*
 * Guided forms: multi-step operations (add client, record payment, book session, update
 * details, create workout plan) built from interactive lists and reply buttons.
 *
 * This is the Whapi-compatible equivalent of WhatsApp Flows: one question per message,
 * options as taps (typing is accepted too), Back / Skip / Cancel on every step and a
 * summary to confirm before anything is saved. Submitting calls the same tool handlers
 * the AI uses, so validation, clash checks and side effects are identical.
 *
 * Ids: fm_start_<form>[_<clientId>], fm_opt_<stepKey>_<n>, fm_back, fm_skip, fm_cancel, fm_ok,
 *      fm_onb_<clientId> (send onboarding after adding a client).
 */

type Trainer = any;
type Opt = { value: string; title: string; description?: string };
type Data = Record<string, any>;
type Prompt = { question: string; options?: Opt[]; typed?: string; skippable?: boolean };
type Step = {
  key: string;
  label: string;
  when?: (d: Data) => boolean;
  prompt: (d: Data, t: Trainer) => Promise<Prompt> | Prompt;
  /** Typed answer → value (+ label). Throw an Error with a helpful message to re-ask. */
  parse?: (input: string, d: Data, t: Trainer) => Promise<{ value: any; label?: string }> | { value: any; label?: string };
};
type Result = { body: string; buttons: { id: string; title: string }[]; retryStep?: string };
type Form = { kind: string; title: string; steps: Step[]; submit: (d: Data, t: Trainer, phone: string) => Promise<Result> };
type State = { kind: string; step: number; data: Data; history: number[]; at: number };

const TTL = 20 * 60 * 1000;
const states = new Map<string, State>();
export const formActive = (phone: string) => {
  const s = states.get(phone);
  return !!s && Date.now() - s.at < TTL;
};

// ------------------------------------------------------------------ parsers

const num = (input: string, what = 'a number') => {
  const m = input.match(/(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(k\b)?/i);
  const n = m ? Number(m[1].replace(/,/g, '') + (m[2] ? `.${m[2]}` : '')) * (m[3] ? 1000 : 1) : NaN;
  if (!m || !Number.isFinite(n) || n <= 0) throw new Error(`Please type ${what}, e.g. 500.`);
  return n;
};
const int = (input: string, min: number, max: number) => {
  const n = Math.round(num(input));
  if (n < min || n > max) throw new Error(`Please type a number between ${min} and ${max}.`);
  return { value: n, label: String(n) };
};
const phoneNumber = (input: string) => {
  const found = extractDetails(input).phone; // "+91 98765 43210, 10 sessions…" → just the number
  if (found) return { value: found, label: found };
  const digits = input.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) throw new Error('Please type the full WhatsApp number with country code, e.g. +91 98765 43210.');
  return { value: `+${digits}`, label: `+${digits}` };
};
function date(input: string, tz: string) {
  const t = input.trim().toLowerCase();
  const now = DateTime.now().setZone(tz);
  if (t === 'today') return now.startOf('day');
  if (t === 'tomorrow') return now.plus({ days: 1 }).startOf('day');
  for (const f of ['yyyy-MM-dd', 'd LLL', 'd LLLL', 'LLL d', 'LLLL d', 'd/M', 'd/M/yyyy', 'd LLL yyyy', 'cccc', 'ccc']) {
    let d = DateTime.fromFormat(input.trim(), f, { zone: tz, locale: 'en' });
    if (!d.isValid) continue;
    if (f === 'cccc' || f === 'ccc') {
      d = now.startOf('day');
      const target = DateTime.fromFormat(input.trim(), f, { locale: 'en' }).weekday;
      while (d.weekday !== target || d <= now.startOf('day')) d = d.plus({ days: 1 });
    } else if (!f.includes('y') && d < now.startOf('day')) d = d.plus({ years: 1 });
    return d;
  }
  throw new Error('Please type a date like *20 Dec*, *2026-12-20*, *tomorrow* or *Friday*.');
}
function time(input: string) {
  const m = input.trim().toLowerCase().replace(/\s+/g, '').match(/^(\d{1,2})(?:[:.](\d{2}))?(am|pm)?$/);
  if (!m) throw new Error('Please type a time like *17:30* or *5:30pm*.');
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  if (m[3] === 'pm' && h < 12) h += 12;
  if (m[3] === 'am' && h === 12) h = 0;
  if (h > 23 || min > 59) throw new Error('Please type a time like *17:30* or *5:30pm*.');
  const v = `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  return { value: v, label: DateTime.fromFormat(v, 'HH:mm').toFormat('h:mm a') };
}

// ------------------------------------------------------------------ shared steps

const clientStep: Step = {
  key: 'client',
  label: 'Client',
  async prompt(_d, t) {
    const { data } = await db.from('clients').select('id, full_name, status').eq('trainer_id', t.id).is('deleted_at', null).order('updated_at', { ascending: false }).limit(40);
    const rows = ((data ?? []) as any[]).sort((a, b) => Number(a.status !== 'active') - Number(b.status !== 'active')).slice(0, 8);
    return { question: 'Which client? Tap one, or type a name, phone number or client ID.', options: rows.map((c) => ({ value: c.id, title: c.full_name, description: `ID ${shortId(c.id)}${c.status === 'active' ? '' : ' · inactive'}` })), typed: 'name' };
  },
  async parse(input, _d, t) {
    const m = await matchClients(t.id, input);
    if (m.length === 1) return { value: m[0].id, label: m[0].full_name };
    if (!m.length) throw new Error(`No client matches *${input}*. Try part of the name or the phone number.`);
    throw new Error(`Several clients match: ${m.slice(0, 6).map((c) => `*${c.full_name}*`).join(', ')}. Type more of the name.`);
  },
};

const currencyStep = (when: (d: Data) => boolean): Step => ({
  key: 'currency',
  label: 'Currency',
  when,
  prompt: (_d, t) => ({
    question: 'Which currency?',
    options: [...new Set([t.default_currency, 'USD', 'GBP', 'EUR', 'AED', 'INR', 'PKR'])].slice(0, 7).map((c) => ({ value: c, title: c })),
    typed: 'code',
  }),
  parse: (input) => {
    const c = extractDetails(input).currency ?? input.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(c)) throw new Error('Please type a 3-letter currency code, e.g. USD.');
    return { value: c, label: c };
  },
});

const sessionsOpts: Opt[] = [
  { value: '0', title: 'No sessions' },
  { value: '5', title: '5 sessions' },
  { value: '10', title: '10 sessions' },
  { value: '12', title: '12 sessions' },
  { value: '20', title: '20 sessions' },
];
const sessionsParse = (input: string) => (/^(no|none|0)$/i.test(input.trim()) ? { value: 0, label: 'No sessions' } : { value: int(input, 1, 200).value, label: `${int(input, 1, 200).value} sessions` });

const METHODS: Opt[] = [
  { value: 'cash', title: '💵 Cash' },
  { value: 'bank_transfer', title: '🏦 Bank transfer' },
  { value: 'card', title: '💳 Card' },
  { value: 'other', title: 'Other' },
];

// ------------------------------------------------------------------ forms

const FORMS: Record<string, Form> = {
  client: {
    kind: 'client',
    title: '➕ Add new client',
    steps: [
      {
        key: 'name', label: 'Name',
        prompt: () => ({ question: "What's the client's full name?", typed: 'name' }),
        parse: (input) => {
          const v = input.trim().replace(/\s+/g, ' ');
          if (v.length < 2 || v.length > 80) throw new Error('Please type the full name (2–80 characters).');
          return { value: v, label: v };
        },
      },
      {
        key: 'phone', label: 'WhatsApp',
        prompt: (d) => ({ question: `What's *${d.name}*'s WhatsApp number (with country code)?\n_Type *skip* if you don't have it yet._`, typed: 'number', skippable: true }),
        parse: phoneNumber,
      },
      {
        key: 'package', label: 'Package',
        prompt: () => ({ question: 'What package did they buy?\n_e.g. *12 sessions, 2000 USD, paid cash* — or type *skip*._', typed: 'package', skippable: true }),
        parse: (input, d, t) => {
          const x = extractDetails(input);
          if (x.sessions !== undefined && x.amount === undefined) {
            // "10 sessions 500": the other number is the price.
            const other = input.replace(/\b\d{1,3}\s*(?:pt\s+)?(?:sessions?|classes|class)\b/i, ' ').match(/(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(k\b)?/i);
            if (other) x.amount = Number(other[1].replace(/,/g, '') + (other[2] ? `.${other[2]}` : '')) * (other[3] ? 1000 : 1);
          }
          if (x.sessions === undefined && x.amount === undefined) {
            if (/^\s*\d{1,3}\s*$/.test(input)) x.sessions = Number(input.trim());
            else throw new Error('I couldn\'t find the sessions or the price. Try *10 sessions, 500 USD, paid*.');
          }
          applyDetails(d, x, t, true);
          return { value: d.package, label: d.packageLabel };
        },
      },
      {
        key: 'status', label: 'Payment', when: (d) => d.amount > 0,
        prompt: (d, t) => ({ question: `Has the ${fmtMoney(d.amount, d.currency ?? t.default_currency)} been paid?`, options: [{ value: 'paid', title: '✅ Paid' }, { value: 'pending', title: '⏳ Not yet' }] }),
        parse: (input, d) => {
          const yn = yesNo(input);
          if (yn === null) throw new Error('Please reply *yes* or *no*.');
          const x = extractDetails(input);
          if (x.method) d.method = x.method;
          return yn ? { value: 'paid', label: `Paid${x.method ? ` (${x.method.replace('_', ' ')})` : ''}` } : { value: 'pending', label: 'Not paid yet' };
        },
      },
    ],
    async submit(d, t, phone) {
      const r = await runTool(t, phone, 'create_client', {
        full_name: d.name, phone: d.phone ?? undefined, sessions: d.sessions || undefined, amount: d.amount ?? undefined,
        currency: d.currency ?? undefined, paid: d.status ? d.status === 'paid' : undefined, method: d.method ?? undefined, goals: d.goal ?? undefined,
        physical_limitations: d.limitations ?? undefined,
      });
      if (r?.warning) {
        const id = r.warning.match(/client_id ([0-9a-f-]{36})/)?.[1];
        return { body: `⚠️ A client called *${d.name}* already exists. Nothing was created.\nTo add a second client with the same name, type: "add ${d.name} anyway".`, buttons: [...(id ? [B.open(id)] : []), B.home] };
      }
      const id = r.client_id;
      const pack = d.sessions ? `\n📦 ${d.sessions} sessions${d.amount ? ` · ${fmtMoney(d.amount, d.currency ?? t.default_currency)} ${d.status === 'paid' ? 'paid' : 'pending'}` : ''}` : '';
      return {
        body: `✅ *${d.name}* added.\n🆔 Client ID *${shortId(id)}*${pack}${d.phone ? '\n\nSend them the onboarding questions now (consent, goals, injuries, equipment)?' : '\n\nAdd their WhatsApp number later to enable reminders and onboarding.'}`,
        buttons: [...(d.phone ? [{ id: `fm_onb_${id}`, title: '📨 Send onboarding' }] : []), B.open(id), B.home],
      };
    },
  },

  payment: {
    kind: 'payment',
    title: '💳 Record payment',
    steps: [
      clientStep,
      { key: 'amount', label: 'Amount', prompt: (d) => ({ question: `How much did *${d.clientLabel}* pay (or owe)? Number only.`, typed: 'amount' }), parse: (i) => ({ value: num(i, 'the amount'), label: String(num(i)) }) },
      currencyStep(() => true),
      { key: 'status', label: 'Status', prompt: () => ({ question: 'Is it paid?', options: [{ value: 'paid', title: '✅ Paid' }, { value: 'pending', title: '⏳ Pending' }] }) },
      { key: 'method', label: 'Method', when: (d) => d.status === 'paid', prompt: () => ({ question: 'How was it paid?', options: METHODS }) },
      {
        key: 'due', label: 'Due', when: (d) => d.status === 'pending',
        prompt: (_d, t) => {
          const now = DateTime.now().setZone(t.timezone);
          const o = (d: DateTime, title: string) => ({ value: d.toISODate()!, title: `${title} · ${d.toFormat('d LLL')}` });
          return { question: 'When is it due? Tap or type a date.', options: [o(now, 'Today'), o(now.plus({ days: 7 }), 'In 1 week'), o(now.plus({ days: 14 }), 'In 2 weeks'), o(now.endOf('month'), 'End of month')], typed: 'date', skippable: true };
        },
        parse: (i, _d, t) => { const v = date(i, t.timezone); return { value: v.toISODate(), label: v.toFormat('ccc d LLL') }; },
      },
      { key: 'sessions', label: 'Sessions', prompt: () => ({ question: 'Does this payment buy sessions?', options: sessionsOpts, typed: 'number' }), parse: sessionsParse },
    ],
    async submit(d, t, phone) {
      const r = await runTool(t, phone, 'record_payment', { client: d.client, amount: d.amount, currency: d.currency, status: d.status, method: d.method ?? undefined, due_on: d.due ?? undefined, sessions: d.sessions || undefined });
      return {
        body: `✅ *${r.amount}* ${r.status === 'paid' ? 'received from' : 'recorded as pending for'} *${r.client}*.${d.sessions ? `\n📦 ${d.sessions} sessions added.` : ''}\nSessions left: *${r.balance?.sessions_remaining ?? 0}*${r.status === 'paid' ? '\n🧾 The invoice is issued automatically.' : ''}`,
        buttons: [...(r.status === 'pending' ? [{ id: `cm_rem_${r.payment_id}`, title: '📨 Send reminder' }] : []), B.open(d.client), B.payments].slice(0, 3),
      };
    },
  },

  booking: {
    kind: 'booking',
    title: '📅 Book session',
    steps: [
      clientStep,
      {
        key: 'day', label: 'Day',
        prompt: (d, t) => {
          const now = DateTime.now().setZone(t.timezone).startOf('day');
          const opts = Array.from({ length: 8 }, (_, i) => now.plus({ days: i })).map((x, i) => ({ value: x.toISODate()!, title: `${i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : x.toFormat('cccc')} · ${x.toFormat('d LLL')}` }));
          return { question: `Which day for *${d.clientLabel}*? Tap or type a date.`, options: opts, typed: 'date' };
        },
        parse: (i, _d, t) => { const v = date(i, t.timezone); return { value: v.toISODate(), label: v.toFormat('ccc d LLL') }; },
      },
      {
        key: 'time', label: 'Time',
        async prompt(d, t) {
          const slots = await availableSlots(t, d.day, t.default_session_minutes).catch(() => []);
          const future = slots.filter((s) => s > DateTime.now()).slice(0, d.blockedTime ? 7 : 8);
          // After a rejected time (outside working hours / blocked), offer to book it anyway.
          const force = d.blockedTime ? [{ value: `force:${d.blockedTime}`, title: `📌 ${DateTime.fromFormat(d.blockedTime, 'HH:mm').toFormat('h:mm a')} anyway`, description: 'Outside your usual hours' }] : [];
          return {
            question: future.length ? `Free slots on *${d.dayLabel}*. Tap one or type another time.` : `No free slots inside your working hours on *${d.dayLabel}*. Type a time, e.g. *6:30pm*.`,
            options: [...force, ...future.map((s) => ({ value: s.toFormat('HH:mm'), title: s.toFormat('h:mm a') }))],
            typed: 'time',
          };
        },
        parse: (i) => time(i),
      },
      {
        key: 'minutes', label: 'Length',
        prompt: (_d, t) => ({ question: 'How long is the session?', options: [...new Set([t.default_session_minutes, 30, 45, 60, 90])].slice(0, 5).map((m) => ({ value: String(m), title: `${m} min${m === t.default_session_minutes ? ' (usual)' : ''}` })), typed: 'minutes' }),
        parse: (i) => int(i, 15, 240),
      },
      {
        key: 'repeat', label: 'Repeat',
        prompt: (d) => ({ question: `One session, or every ${DateTime.fromISO(d.day).toFormat('cccc')}?`, options: [{ value: '0', title: 'Just this once' }, { value: '4', title: 'Weekly · 4 weeks' }, { value: '8', title: 'Weekly · 8 weeks' }, { value: '12', title: 'Weekly · 12 weeks' }] }),
      },
    ],
    async submit(d, t, phone) {
      const weekly = Number(d.repeat) > 0;
      const force = String(d.time).startsWith('force:');
      const hhmm = String(d.time).replace('force:', '');
      const r = await runTool(t, phone, 'book_session', {
        client: d.client, start_local: `${d.day}T${hhmm}`, minutes: Number(d.minutes), force,
        ...(weekly ? { weekly_days: [['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'][DateTime.fromISO(d.day).weekday - 1]], weeks: Number(d.repeat) } : {}),
      });
      if (r?.error) {
        const outside = /working hours|blocked/i.test(r.error);
        d.blockedTime = outside ? hhmm : undefined;
        const why = outside ? `${DateTime.fromFormat(hhmm, 'HH:mm').toFormat('h:mm a')} is outside your working hours (or blocked).` : r.error.replace(/\s*Ask the trainer.*$/i, '');
        return { body: `${why} Pick another time${outside ? ', or book it anyway' : ''}.`, buttons: [], retryStep: 'time' };
      }
      const left = r.balance?.sessions_remaining;
      return {
        body: `✅ *${d.clientLabel}* booked for *${d.dayLabel} at ${d.timeLabel.replace(/ anyway$/, '')}* (${d.minutes} min)${weekly ? `, every week for ${d.repeat} weeks` : ''}.${r.reminder ? `\n🔔 ${r.reminder[0].toUpperCase()}${r.reminder.slice(1)}.` : ''}${left != null ? `\nSessions left in package: *${left}*` : ''}`,
        buttons: [B.open(d.client), B.today, B.home],
      };
    },
  },

  update: {
    kind: 'update',
    title: '✏️ Update details',
    steps: [
      clientStep,
      {
        key: 'field', label: 'Field',
        prompt: (d) => ({
          question: `What do you want to change for *${d.clientLabel}*?`,
          options: [
            { value: 'phone', title: '📱 WhatsApp number' },
            { value: 'email', title: '✉️ Email' },
            { value: 'body', title: '📏 Height & weight' },
            { value: 'status', title: '🟢 Status', description: 'Active, paused or archived' },
            { value: 'experience_level', title: '🏋️ Experience level' },
            { value: 'physical_limitations', title: '⚠️ Injuries / limitations' },
            { value: 'available_equipment', title: '🧰 Equipment' },
            { value: 'full_name', title: '👤 Name' },
          ],
        }),
      },
      {
        key: 'value', label: 'New value',
        prompt: (d) => {
          switch (d.field) {
            case 'status': return { question: 'New status?', options: [{ value: 'active', title: '🟢 Active' }, { value: 'paused', title: '⏸️ Paused' }, { value: 'archived', title: '🗄️ Archived' }] };
            case 'experience_level': return { question: 'Experience level?', options: [{ value: 'beginner', title: 'Beginner' }, { value: 'intermediate', title: 'Intermediate' }, { value: 'advanced', title: 'Advanced' }] };
            case 'phone': return { question: 'Type the WhatsApp number with country code.', typed: 'number' };
            case 'email': return { question: 'Type the email address.', typed: 'email' };
            case 'body': return { question: 'Type height and/or weight, e.g. *178 cm 82 kg* or *82kg*.', typed: 'measurements' };
            case 'available_equipment': return { question: 'Type the equipment, separated by commas (e.g. *dumbbells, bench, bands*).', typed: 'list' };
            case 'physical_limitations': return { question: 'Describe injuries or limitations (or type *none*).', typed: 'text' };
            default: return { question: 'Type the new full name.', typed: 'name' };
          }
        },
        parse: (input, d) => {
          const v = input.trim();
          switch (d.field) {
            case 'status':
            case 'experience_level':
              throw new Error('Please tap one of the options.');
            case 'phone': return phoneNumber(v);
            case 'email':
              if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new Error('That doesn\'t look like an email address.');
              return { value: v.toLowerCase(), label: v.toLowerCase() };
            case 'body': {
              const h = v.match(/(\d{2,3}(?:\.\d)?)\s*cm/i)?.[1];
              const w = v.match(/(\d{2,3}(?:\.\d)?)\s*kg/i)?.[1];
              if (!h && !w) throw new Error('Please include units, e.g. *178 cm* and/or *82 kg*.');
              return { value: { height_cm: h ? Number(h) : undefined, weight_kg: w ? Number(w) : undefined }, label: [h && `${h} cm`, w && `${w} kg`].filter(Boolean).join(', ') };
            }
            case 'available_equipment': {
              const items = v.split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean);
              return { value: items, label: items.join(', ') };
            }
            case 'physical_limitations': return { value: /^none$/i.test(v) ? null : v, label: /^none$/i.test(v) ? 'None' : v };
            default:
              if (v.length < 2) throw new Error('Please type the full name.');
              return { value: v, label: v };
          }
        },
      },
    ],
    async submit(d, t, phone) {
      if (d.field === 'body') {
        await runTool(t, phone, 'add_measurement', { client: d.client, weight_kg: d.value.weight_kg, measurements: d.value.height_cm ? { height_cm: d.value.height_cm } : {} });
      } else {
        await runTool(t, phone, 'update_client', { client: d.client, [d.field]: d.value });
      }
      return {
        body: `✅ *${d.clientLabel}* updated.\n${d.fieldLabel}: *${d.valueLabel}*`,
        buttons: [{ id: `fm_start_update_${d.client}`, title: '✏️ Change more' }, B.open(d.client), B.home],
      };
    },
  },

  plan: {
    kind: 'plan',
    title: '🏋️ Create workout plan',
    steps: [
      clientStep,
      {
        key: 'goal', label: 'Focus',
        prompt: (d) => ({ question: `What should *${d.clientLabel}*'s plan focus on? Tap or type.`, options: ['Strength', 'Muscle gain', 'Fat loss', 'General fitness', 'Mobility & rehab', 'Sport performance'].map((g) => ({ value: g, title: g })), typed: 'goal' }),
        parse: (i) => ({ value: i.trim().slice(0, 200), label: i.trim().slice(0, 200) }),
      },
      { key: 'days', label: 'Days / week', prompt: () => ({ question: 'How many training days per week?', options: [2, 3, 4, 5, 6].map((n) => ({ value: String(n), title: `${n} days` })), typed: 'number' }), parse: (i) => int(i, 1, 7) },
      { key: 'weeks', label: 'Length', prompt: () => ({ question: 'How long should the plan run?', options: [4, 8, 12].map((n) => ({ value: String(n), title: `${n} weeks` })), typed: 'weeks' }), parse: (i) => int(i, 1, 26) },
      {
        key: 'extra', label: 'Notes',
        prompt: () => ({ question: 'Anything else? E.g. *no barbell*, *home workouts*, *knee-friendly*. Tap *Skip* if not.', typed: 'text', skippable: true }),
        parse: (i) => ({ value: i.trim().slice(0, 500), label: i.trim().slice(0, 120) }),
      },
    ],
    async submit(d, t, phone) {
      await text(t, phone, `⏳ Drafting *${d.clientLabel}*'s plan from their goals, records and limitations… (about 20 seconds)`);
      const r = await runTool(t, phone, 'generate_workout_plan', { client: d.client, goal: d.goal, days_per_week: Number(d.days), weeks: Number(d.weeks), extra_instructions: d.extra ?? undefined });
      if (!r?.plan_id) return { body: `⚠️ ${r?.error ?? 'The plan could not be created.'}`, buttons: [B.open(d.client), B.home] };
      await planDetail(t, phone, r.plan_id);
      return { body: '', buttons: [] }; // planDetail already sent the draft with Approve & send
    },
  },
};

// ------------------------------------------------------------------ engine

const stepOf = (s: State) => FORMS[s.kind].steps[s.step];
const applicable = (form: Form, i: number, d: Data) => !form.steps[i].when || form.steps[i].when!(d);

function nextStep(form: Form, from: number, d: Data) {
  let i = from;
  // Steps already answered (e.g. several details given in one message) are skipped.
  while (i < form.steps.length && (!applicable(form, i, d) || d[form.steps[i].key] !== undefined)) i++;
  return i; // === steps.length → confirmation
}

function countSteps(form: Form, d: Data) {
  return form.steps.filter((_, i) => applicable(form, i, d)).length;
}

async function render(t: Trainer, phone: string, s: State, error?: string) {
  const form = FORMS[s.kind];
  if (s.step >= form.steps.length) return renderConfirm(t, phone, s);
  const step = stepOf(s);
  const p = await step.prompt(s.data, t);
  const n = form.steps.slice(0, s.step + 1).filter((_, i) => applicable(form, i, s.data)).length;
  const header = `${form.title}`;
  const footer = `Step ${n} of ${countSteps(form, s.data)} · type CANCEL to stop`;
  const body = `${error ? `⚠️ ${error}\n\n` : ''}${p.question}`;
  const nav = [
    ...(p.skippable ? [{ id: 'fm_skip', title: '⏭️ Skip' }] : []),
    ...(s.history.length ? [{ id: 'fm_back', title: '↩ Back' }] : []),
    { id: 'fm_cancel', title: '✖ Cancel' },
  ];
  const opts = p.options ?? [];
  // Typed answers: a plain message, like a person asking. (skip / back / cancel can be typed.)
  if (!opts.length) return text(t, phone, body);
  if (opts.length + nav.length <= 3) {
    return buttons(t, phone, body, [...opts.map((o, i) => ({ id: `fm_opt_${step.key}_${i}`, title: o.title })), ...nav], header, footer);
  }
  return list(t, phone, {
    header,
    body,
    footer,
    button: 'Choose',
    sections: [
      { title: step.label, rows: opts.slice(0, 10 - nav.length).map((o, i) => ({ id: `fm_opt_${step.key}_${i}`, title: o.title, description: o.description })) },
      { title: 'Navigate', rows: nav },
    ],
  });
}

async function renderConfirm(t: Trainer, phone: string, s: State) {
  const form = FORMS[s.kind];
  const lines = form.steps
    .filter((st, i) => applicable(form, i, s.data) && s.data[st.key] != null && s.data[st.key] !== '')
    .map((st) => `• ${st.label}: *${s.data[`${st.key}Label`] ?? s.data[st.key]}*`);
  if (s.data.goal) lines.push(`• Goal: *${s.data.goal}*`);
  if (s.data.limitations) lines.push(`• Limitations: *${s.data.limitations}*`);
  return buttons(t, phone, `Please check:\n\n${lines.join('\n')}\n\nSave this?`, [
    { id: 'fm_ok', title: '✅ Confirm' },
    { id: 'fm_back', title: '↩ Back' },
    { id: 'fm_cancel', title: '✖ Cancel' },
  ], form.title, 'Nothing is saved until you confirm');
}

const optLabel = (o: Opt) => o.title.replace(/^[^\p{L}\p{N}]+/u, '');
/** Option values are strings; numeric ones (sessions, minutes, weeks) are stored as numbers. Ids/dates/times stay strings. */
const optValue = (o: Opt) => (/^\d+$/.test(o.value) ? Number(o.value) : o.value);

function setValue(s: State, key: string, value: any, label?: string) {
  s.data[key] = value;
  s.data[`${key}Label`] = label ?? (value == null ? undefined : String(value));
}

const p0skippable = (p: Prompt) => !!p.skippable;
const pkgLabel = (d: Data, t: Trainer) =>
  [d.sessions ? `${d.sessions} sessions` : d.sessions === 0 ? 'No sessions' : '', d.amount ? fmtMoney(d.amount, d.currency ?? t.default_currency) : '']
    .filter(Boolean).join(' · ') || 'None';

/** Copies details recognised in free text into the add-client form, without overwriting answers. */
function applyDetails(d: Data, x: Details, t: Trainer, force = false) {
  const set = (k: string, v: any, label?: string) => {
    if (v === undefined || (!force && d[k] !== undefined)) return;
    d[k] = v;
    d[`${k}Label`] = label ?? String(v);
  };
  if (x.phone) set('phone', x.phone);
  if (x.sessions !== undefined || x.amount !== undefined) {
    if (force || d.package === undefined) {
      d.sessions = x.sessions ?? d.sessions;
      d.amount = x.amount ?? d.amount;
      d.currency = x.currency ?? d.currency ?? (d.amount ? t.default_currency : undefined);
      d.package = true;
      d.packageLabel = pkgLabel(d, t);
    }
  } else if (x.currency && d.amount) d.currency = x.currency;
  if (x.status) set('status', x.status, x.status === 'paid' ? `Paid${x.method ? ` (${x.method.replace('_', ' ')})` : ''}` : 'Not paid yet');
  if (x.method) d.method = d.method ?? x.method;
  if (x.goal) d.goal = d.goal ?? x.goal;
  if (x.limitations) d.limitations = d.limitations ?? x.limitations;
  if (d.package) d.packageLabel = pkgLabel(d, t);
}

async function advance(t: Trainer, phone: string, s: State) {
  const form = FORMS[s.kind];
  s.history.push(s.step);
  // After fixing one answer at the confirmation stage (e.g. a rejected time), go back to the summary.
  s.step = s.data._backToConfirm ? form.steps.length : nextStep(form, s.step + 1, s.data);
  delete s.data._backToConfirm;
  s.at = Date.now();
  await render(t, phone, s);
}

export async function startForm(t: Trainer, phone: string, kind: string, clientId?: string, said?: string): Promise<string | null> {
  const form = FORMS[kind];
  if (!form) return null;
  const s: State = { kind, step: 0, data: {}, history: [], at: Date.now() };
  // "Add new client Qasim +91…, 10 sessions 500 usd paid": fill everything that was said.
  const cmd = kind === 'client' && said ? parseAddClient(said) : null;
  if (cmd) {
    applyDetails(s.data, cmd.details, t);
    if (cmd.name) setValue(s, 'name', cmd.name, cmd.name);
    s.step = nextStep(form, 0, s.data);
    if (s.step > 0) s.history.push(0);
  }
  if (clientId && form.steps[0].key === 'client') {
    const c = await owned('clients', t.id, clientId, 'id, full_name');
    if (c) {
      setValue(s, 'client', c.id, c.full_name);
      s.step = nextStep(form, 1, s.data);
    }
  }
  states.set(phone, s);
  await render(t, phone, s);
  return `Started the "${form.title.replace(/^\S+\s/, '')}" form${s.data.client ? ` for ${s.data.clientLabel} (client_id ${s.data.client})` : ''}.`;
}

/**
 * Handles form taps and typed answers. Returns a note for conversation memory, or null
 * when the message isn't for a form (then the menu / AI handle it).
 */
export async function handleForm(t: Trainer, phone: string, msg: { text?: string; replyId?: string }): Promise<string | null> {
  const id = msg.replyId ?? '';
  const raw = (msg.text ?? '').trim();

  if (id.startsWith('fm_start_')) {
    const [, , kind, clientId] = id.split('_');
    return startForm(t, phone, kind, clientId);
  }
  if (id.startsWith('fm_onb_')) {
    const clientId = id.slice('fm_onb_'.length);
    try {
      const r = await runTool(t, phone, 'start_onboarding', { client: clientId });
      await buttons(t, phone, `📨 Onboarding sent to *${r.client}*. You'll get a summary when they finish.`, [B.open(clientId), B.home]);
      return `Sent onboarding to ${r.client} (client_id ${clientId}).`;
    } catch (e) {
      await buttons(t, phone, `⚠️ ${(e as Error).message}`, [B.open(clientId), B.home]);
      return 'Onboarding could not be sent.';
    }
  }

  const s = states.get(phone);
  const live = s && Date.now() - s.at < TTL;
  if (!live) {
    if (s) states.delete(phone);
    if (id.startsWith('fm_')) {
      await buttons(t, phone, 'That form is closed (finished, cancelled or timed out). Start a new one from Quick actions.', [{ id: 'cm_quick', title: '⚡ Quick actions' }, B.home]);
      return 'Told the trainer the form is closed.';
    }
    return null;
  }
  // Leaving the form: another menu tap, or "menu".
  if (id.startsWith('cm_') || /^(menu|main menu|home)$/i.test(raw)) {
    states.delete(phone);
    return null;
  }
  const form = FORMS[s!.kind];
  const st = s!;

  if (id === 'fm_cancel' || /^(cancel|stop|exit|quit)$/i.test(raw)) {
    states.delete(phone);
    await buttons(t, phone, `✖ ${form.title.replace(/^\S+\s/, '')} cancelled. Nothing was saved.`, [{ id: 'cm_quick', title: '⚡ Quick actions' }, B.home]);
    return 'Form cancelled.';
  }
  if (id === 'fm_back' || /^back$/i.test(raw)) {
    if (st.history.length) st.step = st.history.pop()!;
    st.at = Date.now();
    await render(t, phone, st);
    return 'Form: went back a step.';
  }

  // Confirmation
  if (st.step >= form.steps.length) {
    if (id !== 'fm_ok' && !/^(confirm|save|save it)$/i.test(raw) && yesNo(raw) !== true) {
      // A correction typed at the summary ("phone +91…", "10 sessions 800 usd") updates it.
      const fix = st.kind === 'client' && raw ? extractDetails(raw) : {};
      if (Object.keys(fix).length) applyDetails(st.data, fix, t, true);
      if (yesNo(raw) === false) {
        states.delete(phone);
        await buttons(t, phone, `✖ ${form.title.replace(/^\S+\s/, '')} cancelled. Nothing was saved.`, [{ id: 'cm_quick', title: '⚡ Quick actions' }, B.home]);
        return 'Form cancelled.';
      }
      await renderConfirm(t, phone, st);
      return 'Form: waiting for confirmation.';
    }
    states.delete(phone);
    let r: Result;
    try {
      r = await form.submit(st.data, t, phone);
    } catch (e) {
      r = { body: `⚠️ ${(e as Error).message}`, buttons: [B.home] };
    }
    if (r.retryStep) {
      const i = form.steps.findIndex((x) => x.key === r.retryStep);
      st.step = i;
      st.data._backToConfirm = true;
      st.at = Date.now();
      states.set(phone, st);
      await render(t, phone, st, r.body);
      return `Form submit failed; asked again for ${r.retryStep}.`;
    }
    if (r.body) await buttons(t, phone, r.body, r.buttons, form.title);
    return `Completed "${form.title.replace(/^\S+\s/, '')}": ${JSON.stringify(Object.fromEntries(Object.entries(st.data).filter(([k]) => !k.endsWith('Label'))))}.`;
  }

  const step = stepOf(st);
  if (id === 'fm_skip' || (/^(skip|later|none|nothing|no number|na|n\/a)$/i.test(raw) && p0skippable(await step.prompt(st.data, t)))) {
    setValue(st, step.key, null);
    await advance(t, phone, st);
    return `Form: skipped ${step.label}.`;
  }

  const p = await step.prompt(st.data, t);
  const opts = p.options ?? [];
  const tapped = id.match(/^fm_opt_([a-z_]+)_(\d+)$/);
  if (tapped) {
    if (tapped[1] !== step.key || !opts[Number(tapped[2])]) {
      await render(t, phone, st, 'That button belongs to an earlier step.');
      return 'Form: stale tap ignored.';
    }
    const o = opts[Number(tapped[2])];
    setValue(st, step.key, optValue(o), optLabel(o));
    await advance(t, phone, st);
    return `Form: ${step.label} = ${o.title}.`;
  }
  if (!raw || id) {
    await render(t, phone, st);
    return 'Form: re-asked.';
  }

  // Typed answer: an option number, an option title, or free input.
  // A bare number picks an option, except where the answer itself is a number (sessions, amount…).
  const byNumber = /^\d{1,2}$/.test(raw) && (!step.parse || step.key === 'client') ? opts[Number(raw) - 1] : undefined;
  const low = raw.toLowerCase();
  const byTitle = opts.find((o) => optLabel(o).toLowerCase() === low);
  // "yes paid" → Paid, "not yet" → Not yet / Pending; "tomorrow 5pm"-style partial titles.
  const yn = opts.some((o) => o.value === 'paid') ? yesNo(raw) : null;
  const byYesNo = yn === null ? undefined : opts.find((o) => o.value === (yn ? 'paid' : 'pending'));
  const loose = low.length >= 3 ? opts.filter((o) => { const l = optLabel(o).toLowerCase(); return l.startsWith(low) || low.includes(l); }) : [];
  const o = byNumber ?? byTitle ?? byYesNo ?? (loose.length === 1 ? loose[0] : undefined);
  if (o && st.kind === 'client') applyDetails(st.data, extractDetails(raw), t);
  if (o) {
    setValue(st, step.key, optValue(o), optLabel(o));
    await advance(t, phone, st);
    return `Form: ${step.label} = ${o.title}.`;
  }
  if (!step.parse) {
    await render(t, phone, st, 'Please tap one of the options.');
    return 'Form: invalid answer.';
  }
  try {
    const v = await step.parse(raw, st.data, t);
    setValue(st, step.key, v.value, v.label);
    // Extra details in the same message ("+91…, 12 sessions, paid") fill the later questions.
    if (st.kind === 'client' && step.key !== 'name') applyDetails(st.data, extractDetails(raw), t);
  } catch (e) {
    st.at = Date.now();
    await render(t, phone, st, (e as Error).message);
    return 'Form: invalid answer, asked again.';
  }
  await advance(t, phone, st);
  return `Form: ${step.label} = ${st.data[`${step.key}Label`]}.`;
}

/** Plain phrases that open a form ("add client", "record payment", "book session"…). */
export function formIntent(text: string): string | null {
  const t = text.trim().toLowerCase().replace(/[.!?]+$/, '');
  if (/^(add|new|create)\s+(a\s+)?(new\s+)?client$/.test(t)) return 'client';
  if (parseAddClient(text)) return 'client';
  if (/^(record|add|log|new)\s+(a\s+)?payment$/.test(t)) return 'payment';
  if (/^(book|schedule|new)\s+(a\s+)?session$/.test(t)) return 'booking';
  if (/^(update|edit|change)\s+(client\s+)?(details|client|profile)$/.test(t)) return 'update';
  if (/^(create|make|new|generate)\s+(a\s+)?(workout\s+)?plan$/.test(t)) return 'plan';
  if (/^(quick\s+)?actions$/.test(t)) return 'quick';
  return null;
}
