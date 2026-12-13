import { DateTime } from 'luxon';

/** Parses a local date-time the model produced ("2026-12-14T17:00") in the trainer's zone. */
export function parseLocal(value: string, zone: string): DateTime {
  let dt = DateTime.fromISO(value, { zone });
  if (!dt.isValid) dt = DateTime.fromSQL(value, { zone });
  if (!dt.isValid) throw new Error(`Could not understand the date/time "${value}". Use ISO format like 2026-12-14T17:00.`);
  return dt;
}

export const fmtDateTime = (iso: string | Date, zone: string) =>
  (typeof iso === 'string' ? DateTime.fromISO(iso) : DateTime.fromJSDate(iso)).setZone(zone).toFormat("ccc d LLL 'at' h:mm a");

/** Date-only values ("2026-12-13") are calendar dates and must not be shifted across time zones. */
export const fmtDate = (iso: string, zone: string) =>
  (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? DateTime.fromISO(iso, { zone }) : DateTime.fromISO(iso).setZone(zone)).toFormat('ccc d LLL yyyy');

export const fmtTime = (iso: string, zone: string) => DateTime.fromISO(iso).setZone(zone).toFormat('h:mm a');

export const fmtMoney = (amount: number | string, currency: string) =>
  `${currency} ${Number(amount).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

export function nowContext(zone: string) {
  const now = DateTime.now().setZone(zone);
  return `Current date and time for the trainer: ${now.toFormat("cccc d LLLL yyyy, HH:mm")} (${zone}).`;
}
