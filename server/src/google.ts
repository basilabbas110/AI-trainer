import crypto from 'node:crypto';
import { config } from './config.js';
import { db } from './clients.js';

/**
 * Optional Google Calendar sync. Each trainer connects once from the dashboard
 * (Settings → Connect Google Calendar); bookings are then mirrored to their calendar.
 */

export const googleEnabled = () => Boolean(config.google.clientId && config.google.clientSecret);
const redirectUri = () => `${config.publicServerUrl}/oauth/google/callback`;

function sign(value: string) {
  return crypto.createHmac('sha256', config.internalSecret).update(value).digest('hex').slice(0, 32);
}

export function authUrl(trainerId: string) {
  const state = `${trainerId}.${Date.now()}`;
  const params = new URLSearchParams({
    client_id: config.google.clientId!,
    redirect_uri: redirectUri(),
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    scope: 'https://www.googleapis.com/auth/calendar.events',
    state: `${state}.${sign(state)}`,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

/** Returns the trainer id if the state is authentic and less than 15 minutes old. */
export function verifyState(state: string): string | null {
  const [trainerId, ts, sig] = state.split('.');
  if (!trainerId || !ts || !sig) return null;
  if (sign(`${trainerId}.${ts}`) !== sig) return null;
  if (Date.now() - Number(ts) > 15 * 60 * 1000) return null;
  return trainerId;
}

export async function exchangeCode(trainerId: string, code: string) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: config.google.clientId!,
      client_secret: config.google.clientSecret!,
      redirect_uri: redirectUri(),
      grant_type: 'authorization_code',
    }),
  });
  const json: any = await res.json();
  if (!res.ok || !json.refresh_token) throw new Error(json.error_description ?? 'Google did not return a refresh token');
  await db.from('trainer_secrets').upsert({ trainer_id: trainerId, google_refresh_token: json.refresh_token, updated_at: new Date().toISOString() });
  await db.from('trainers').update({ google_connected_at: new Date().toISOString(), google_calendar_id: 'primary' }).eq('id', trainerId);
}

async function accessToken(trainerId: string): Promise<string | null> {
  if (!googleEnabled()) return null;
  const { data } = await db.from('trainer_secrets').select('google_refresh_token').eq('trainer_id', trainerId).maybeSingle();
  if (!data?.google_refresh_token) return null;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: data.google_refresh_token,
      client_id: config.google.clientId!,
      client_secret: config.google.clientSecret!,
      grant_type: 'refresh_token',
    }),
  });
  const json: any = await res.json();
  return res.ok ? json.access_token : null;
}

/** Creates or updates the Google event for a booking. Failures never block the booking. */
export async function syncBooking(trainer: any, booking: any, clientName: string) {
  try {
    const token = await accessToken(trainer.id);
    if (!token) return;
    const cal = encodeURIComponent(trainer.google_calendar_id ?? 'primary');
    const base = `https://www.googleapis.com/calendar/v3/calendars/${cal}/events`;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    if (['cancelled', 'no_show'].includes(booking.status)) {
      if (booking.google_event_id && booking.status === 'cancelled') {
        await fetch(`${base}/${booking.google_event_id}`, { method: 'DELETE', headers });
      }
      return;
    }
    const body = JSON.stringify({
      summary: `PT – ${clientName}`,
      location: booking.location ?? undefined,
      start: { dateTime: booking.starts_at, timeZone: trainer.timezone },
      end: { dateTime: booking.ends_at, timeZone: trainer.timezone },
      extendedProperties: { private: { booking_id: booking.id } },
    });
    if (booking.google_event_id) {
      await fetch(`${base}/${booking.google_event_id}`, { method: 'PATCH', headers, body });
    } else {
      const res = await fetch(base, { method: 'POST', headers, body });
      const json: any = await res.json();
      if (res.ok && json.id) await db.from('bookings').update({ google_event_id: json.id }).eq('id', booking.id);
    }
  } catch (e) {
    console.warn('Google Calendar sync failed', e);
  }
}
