import { createClient } from '@supabase/supabase-js';
import OpenAI from 'openai';
import { config } from './config.js';

/** Service-role client: bypasses RLS. Always filter by trainer_id yourself. */
export const db = createClient(config.supabase.url, config.supabase.serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

export const openai = new OpenAI({ apiKey: config.openai.apiKey, baseURL: config.openai.baseURL });

/** Throws on a Supabase error (or missing row) and returns data. */
export function must<T>(res: { data: T; error: { message: string } | null }, what = 'database'): NonNullable<T> {
  if (res.error) throw new Error(`${what}: ${res.error.message}`);
  if (res.data === null || res.data === undefined) throw new Error(`${what}: no data returned`);
  return res.data as NonNullable<T>;
}

/** Throws on a Supabase error; for writes that return no rows. */
export function ok(res: { error: { message: string } | null }, what = 'database'): void {
  if (res.error) throw new Error(`${what}: ${res.error.message}`);
}
