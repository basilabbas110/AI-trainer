/*
 * Understands everyday trainer sentences without the AI, so the add-client form can fill
 * several answers from one message ("14 sessions, paid 2000 usd cash") or from the
 * command itself ("add new client Qasim +91 63333 10067, 10 sessions 500 aed paid").
 */

export type Details = {
  phone?: string;
  sessions?: number;
  amount?: number;
  currency?: string;
  status?: 'paid' | 'pending';
  method?: 'cash' | 'bank_transfer' | 'card' | 'other';
  goal?: string;
  limitations?: string;
};

const CURRENCY: Record<string, string> = {
  usd: 'USD', dollar: 'USD', dollars: 'USD', $: 'USD',
  gbp: 'GBP', pound: 'GBP', pounds: 'GBP', '£': 'GBP',
  eur: 'EUR', euro: 'EUR', euros: 'EUR', '€': 'EUR',
  aed: 'AED', dirham: 'AED', dirhams: 'AED', dhs: 'AED',
  inr: 'INR', rs: 'INR', 'rs.': 'INR', rupee: 'INR', rupees: 'INR', '₹': 'INR',
  pkr: 'PKR', sar: 'SAR', riyal: 'SAR', riyals: 'SAR', qar: 'QAR', cad: 'CAD', aud: 'AUD',
};
const CUR = Object.keys(CURRENCY).map((k) => k.replace(/[.$]/g, '\\$&')).sort((a, b) => b.length - a.length).join('|');
const AMOUNT = '(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d{1,2}))?\\s*(k)?';

const GOALS: [RegExp, string][] = [
  [/\b(fat|weight)\s*loss\b|\blose\s+(weight|fat)\b/i, 'Fat loss'],
  [/\bmuscle\s*(gain|building)\b|\bbulk(ing)?\b|\bgain\s+muscle\b/i, 'Muscle gain'],
  [/\bstrength\b/i, 'Strength'],
  [/\b(mobility|rehab|rehabilitation)\b/i, 'Mobility & rehab'],
  [/\bgeneral\s+fitness\b/i, 'General fitness'],
];

const money = (n: string, dec?: string, k?: string) => (Number(n.replace(/,/g, '') + (dec ? `.${dec}` : '')) || 0) * (k ? 1000 : 1);

/** Pulls every detail it can recognise out of free text. Unknown parts are ignored. */
export function extractDetails(input: string): Details {
  const d: Details = {};
  let t = ` ${input.replace(/\s+/g, ' ').trim()} `;

  // Phone: + or 9+ digits, spaces / dashes allowed ("+91 63333 10067", "07700-900123").
  const ph = t.match(/(\+\s?\d[\d\s-]{6,18}\d|\b\d[\d\s-]{8,18}\d\b)/);
  if (ph) {
    const digits = ph[1].replace(/\D/g, '');
    if (digits.length >= 9 && digits.length <= 15) {
      d.phone = `+${digits.replace(/^00/, '')}`;
      t = t.replace(ph[1], ' ');
    }
  }

  // Sessions: "14 sessions", "10 pt sessions", "12 classes".
  const se = t.match(/\b(\d{1,3})\s*(?:pt\s+|personal\s+training\s+)?(?:sessions?|session|classes|class|sesh)\b/i);
  if (se) {
    d.sessions = Number(se[1]);
    t = t.replace(se[0], ' ');
  } else if (/\b(no|zero|0)\s+sessions?\b/i.test(t)) d.sessions = 0;

  // Amount + currency: "2000 usd", "$2000", "1.5k aed", "rs 5000".
  const after = t.match(new RegExp(`${AMOUNT}\\s*(${CUR})(?![a-z])`, 'i'));
  const before = t.match(new RegExp(`(${CUR})\\s*${AMOUNT}`, 'i'));
  if (after) {
    d.amount = money(after[1], after[2], after[3]);
    d.currency = CURRENCY[after[4].toLowerCase()];
    t = t.replace(after[0], ' ');
  } else if (before) {
    d.amount = money(before[2], before[3], before[4]);
    d.currency = CURRENCY[before[1].toLowerCase()];
    t = t.replace(before[0], ' ');
  } else {
    // "paid 2000", "for 2000", "price 2000", "fee 1500" (currency: trainer default).
    const bare = t.match(new RegExp(`\\b(?:paid|payed|pays|for|price|fee|cost|costs|amount|total|of)\\s+${AMOUNT}\\b`, 'i'));
    if (bare) {
      d.amount = money(bare[1], bare[2], bare[3]);
      t = t.replace(bare[0].replace(/^\S+\s+/, ''), ' ');
    }
  }
  if (!d.currency) {
    const c = t.match(new RegExp(`(?:^|\\s)(${CUR})(?![a-z])`, 'i'));
    if (c && /^[a-z]{3}$/i.test(c[1]) && CURRENCY[c[1].toLowerCase()]) d.currency = CURRENCY[c[1].toLowerCase()];
  }

  // Paid or not. Negatives first: "not paid yet", "will pay", "owes".
  if (/\b(not\s+(yet\s+)?paid|unpaid|not\s+yet|pending|will\s+pay|to\s+pay|owes?|due|baaki|baki)\b/i.test(t)) d.status = 'pending';
  else if (/\b(paid|payed|received|got\s+paid|cleared|de\s+diya|diya|done)\b/i.test(t)) d.status = 'paid';

  if (/\bcash\b/i.test(t)) d.method = 'cash';
  else if (/\b(bank|transfer|upi|neft|imps|gpay|google\s+pay|paytm|phonepe|wire)\b/i.test(t)) d.method = 'bank_transfer';
  else if (/\b(card|credit|debit|visa|mastercard)\b/i.test(t)) d.method = 'card';
  if (d.method && !d.status) d.status = 'paid';

  const goal = t.match(/\bgoals?\s*(?:is|:|-)?\s*([^,.;]{3,80})/i);
  if (goal) d.goal = goal[1].trim();
  else for (const [re, g] of GOALS) if (re.test(t)) { d.goal = g; break; }

  const inj = t.match(/\b((?:knee|back|shoulder|neck|hip|ankle|wrist|elbow)\s+(?:injury|pain|problem|issue)|injur(?:y|ed)\s+[^,.;]{2,60})/i);
  if (inj) d.limitations = inj[1].trim();
  return d;
}

const NOT_NAME = new Set(['a', 'an', 'the', 'new', 'client', 'customer', 'member', 'named', 'name', 'called', 'is', 'as', 'and', 'with', 'he', 'she', 'they', 'his', 'her', 'their', 'number', 'phone', 'whatsapp', 'mobile', 'who', 'paid', 'payed', 'for']);
const STOP = /^(?:note|notes|payment|paid|session|sessions|measurement|goal|set|sets|plan|diet|video|reminder|booking|workout|exercise|weight|invoice|meal|progress|photo|attendance)$/i;

/**
 * "Add new client Qasim", "add Qasim as a new client", "new client Musa Khan +44…, 10 sessions",
 * "add client named Ali, paid 500 aed" → { name, details }. Null if it isn't a new-client command.
 */
export function parseAddClient(input: string): { name: string; details: Details } | null {
  const text = input.trim().replace(/[.!?]+$/, '').replace(/\s+/g, ' ');
  let name = '';
  let rest = '';
  // "add Qasim as (a) new client …" / "add Qasim as client"
  let m = text.match(/^(?:please\s+)?(?:add|create|register)\s+([\p{L}][\p{L}' -]{0,40}?)\s+as\s+(?:a\s+)?(?:new\s+)?client\b[,:]?\s*(.*)$/iu);
  if (m) [name, rest] = [m[1], m[2]];
  else {
    // "add (a) new client (named) Qasim …", "new client: Qasim", "add client Qasim …"
    m = text.match(/^(?:please\s+)?(?:(?:add|create|register|make)\s+(?:a\s+)?(?:new\s+)?client|new\s+client)\b(?:\s+(?:named|called|name|is))?[,:]?\s*(.*)$/iu);
    if (m) {
      const words = m[1].split(' ');
      const nameWords: string[] = [];
      for (const w of words) {
        const clean = w.replace(/[,:;]+$/, '');
        if (!/^[\p{L}][\p{L}'-]*$/u.test(clean) || NOT_NAME.has(clean.toLowerCase()) || STOP.test(clean) || nameWords.length === 4) break;
        nameWords.push(clean);
        if (w.endsWith(',') || w.endsWith(':') || w.endsWith(';')) break;
      }
      name = nameWords.join(' ');
      rest = words.slice(nameWords.length).join(' ');
    } else {
      // Plain "add Qasim" / "add Musa Ali" (letters only).
      m = text.match(/^(?:add|new)\s+([\p{L}][\p{L}' -]{0,39})$/iu);
      if (!m || m[1].split(' ').some((w) => STOP.test(w) || NOT_NAME.has(w.toLowerCase())) || m[1].split(' ').length > 4) return null;
      name = m[1];
    }
  }
  name = name.trim();
  if (!name || name.split(' ').some((w) => STOP.test(w))) {
    // "add new client" with no name: still a new-client command.
    return /^(?:please\s+)?(?:(?:add|create|register|make)\s+(?:a\s+)?(?:new\s+)?client|new\s+client)$/i.test(text) ? { name: '', details: {} } : name ? null : rest ? { name: '', details: extractDetails(rest) } : null;
  }
  const pretty = name.replace(/(^|[\s'-])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase());
  return { name: pretty, details: rest ? extractDetails(rest) : {} };
}

/** Yes / no in English, Hinglish and a few common shapes. */
export function yesNo(input: string): boolean | null {
  const t = input.trim().toLowerCase();
  if (/^(y|yes|yeah|yep|yup|ya|haan|han|ha|ji|ok|okay|sure|done|correct|right|paid|yes paid|received|de diya|diya)\b/.test(t)) return true;
  if (/^(n|no|nope|nah|nahi|nahin|not yet|not paid|unpaid|pending|later)\b/.test(t)) return false;
  return null;
}
