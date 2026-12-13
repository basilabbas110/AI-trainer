import { DateTime } from 'luxon';
import { db, must } from '../clients.js';
import { availableSlots, clientBalance, createBooking, notifyTrainer, SlotUnavailable, updateBookingStatus } from '../services.js';
import { fmtDateTime, parseLocal } from '../time.js';
import { schema, type Ctx, type Tool } from './runtime.js';
import { formatPlan } from './trainerTools.js';

/** Hours of notice a client needs to cancel by themselves. */
const CANCEL_NOTICE_HOURS = 12;

const str = (description: string) => ({ type: 'string', description });
const tz = (ctx: Ctx) => ctx.trainer.timezone as string;

export const clientTools: Tool[] = [
  {
    name: 'my_bookings',
    description: 'List my upcoming sessions.',
    parameters: schema({}),
    handler: async (_a, ctx) => {
      const rows = must(await db.from('bookings').select('id, starts_at, status').eq('client_id', ctx.client.id)
        .in('status', ['scheduled', 'confirmed']).gte('starts_at', new Date().toISOString()).order('starts_at').limit(10)) as any[];
      return rows.map((b) => ({ booking_id: b.id, when: fmtDateTime(b.starts_at, tz(ctx)) }));
    },
  },
  {
    name: 'my_balance',
    description: 'How many sessions I have left and any payments due.',
    parameters: schema({}),
    handler: async (_a, ctx) => {
      const pending = must(await db.from('payments').select('amount, currency, due_on, stripe_checkout_url').eq('client_id', ctx.client.id).eq('status', 'pending')) as any[];
      return { ...(await clientBalance(ctx.client.id)), payments_due: pending };
    },
  },
  {
    name: 'free_slots',
    description: "Free session times with my trainer on a date (trainer's local time).",
    parameters: schema({ date: str('YYYY-MM-DD') }, ['date']),
    handler: async ({ date }, ctx) => (await availableSlots(ctx.trainer, date)).map((s) => s.toFormat("ccc d LLL 'at' h:mm a")),
  },
  {
    name: 'book',
    description: 'Book a session at a free time. Confirm the exact time with the client before calling.',
    parameters: schema({ start_local: str('Local date-time, e.g. 2026-12-14T17:00') }, ['start_local']),
    handler: async ({ start_local }, ctx) => {
      const balance = await clientBalance(ctx.client.id);
      try {
        const b = await createBooking({ trainer: ctx.trainer, client: ctx.client, start: parseLocal(start_local, tz(ctx)), source: 'client_whatsapp' });
        await notifyTrainer(ctx.trainer, `📅 ${ctx.client.full_name} booked ${fmtDateTime(b.starts_at, tz(ctx))} via WhatsApp.`);
        return {
          booked: fmtDateTime(b.starts_at, tz(ctx)),
          sessions_remaining: balance.sessions_remaining,
          note: balance.sessions_remaining <= 0 ? 'No prepaid sessions left – remind the client to renew.' : undefined,
        };
      } catch (e) {
        if (e instanceof SlotUnavailable) {
          const date = parseLocal(start_local, tz(ctx)).toISODate()!;
          return { error: 'That time is not available.', free_slots: (await availableSlots(ctx.trainer, date)).slice(0, 6).map((s) => s.toFormat('h:mm a')) };
        }
        throw e;
      }
    },
  },
  {
    name: 'cancel',
    description: `Cancel one of my sessions. Needs ${CANCEL_NOTICE_HOURS}h notice; later cancellations are passed to the trainer.`,
    parameters: schema({ booking_id: str('Booking id from my_bookings'), reason: str('Reason') }, ['booking_id']),
    handler: async ({ booking_id, reason }, ctx) => {
      const b = must(await db.from('bookings').select('*').eq('id', booking_id).eq('client_id', ctx.client.id).single()) as any;
      const hours = DateTime.fromISO(b.starts_at).diffNow('hours').hours;
      if (hours < CANCEL_NOTICE_HOURS) {
        await notifyTrainer(ctx.trainer, `⚠️ ${ctx.client.full_name} wants to cancel ${fmtDateTime(b.starts_at, tz(ctx))} (less than ${CANCEL_NOTICE_HOURS}h notice). Reason: ${reason ?? '—'}`);
        return { cancelled: false, message: `Less than ${CANCEL_NOTICE_HOURS} hours' notice, so your trainer has been asked to decide.` };
      }
      await updateBookingStatus(ctx.trainer, b.id, 'cancelled', { cancelled_reason: reason ?? 'client cancelled' });
      await notifyTrainer(ctx.trainer, `❌ ${ctx.client.full_name} cancelled ${fmtDateTime(b.starts_at, tz(ctx))}.${reason ? ` Reason: ${reason}` : ''}`);
      return { cancelled: true };
    },
  },
  {
    name: 'my_plan',
    description: 'My current workout plan.',
    parameters: schema({}),
    handler: async (_a, ctx) => {
      const plan = (must(await db.from('workout_plans').select('*').eq('client_id', ctx.client.id).in('status', ['approved', 'sent']).order('created_at', { ascending: false }).limit(1)) as any[])[0];
      if (!plan) return 'No plan shared yet.';
      const items = must(await db.from('workout_plan_items').select('*, exercises(name)').eq('plan_id', plan.id).order('day_label').order('position')) as any[];
      const days = new Map<string, any[]>();
      for (const i of items) days.set(i.day_label, [...(days.get(i.day_label) ?? []), { ...i, name: i.exercises?.name }]);
      return formatPlan({ ...plan, days: [...days.entries()].map(([day_label, exercises]) => ({ day_label, exercises })) });
    },
  },
  {
    name: 'my_diet_plan',
    description: 'My current diet / nutrition plan from my trainer.',
    parameters: schema({}),
    handler: async (_a, ctx) => {
      const { data, error } = await db.from('diet_plans').select('title, content, sent_at').eq('client_id', ctx.client.id).eq('status', 'sent').order('sent_at', { ascending: false }).limit(1);
      if (error || !data?.length) return 'No diet plan shared yet. Your trainer can send one.';
      return `*${data[0].title}*\n\n${data[0].content}`;
    },
  },
  {
    name: 'message_trainer',
    description: 'Pass a question or message on to my trainer.',
    parameters: schema({ text: str('Message') }, ['text']),
    handler: async ({ text }, ctx) => {
      await notifyTrainer(ctx.trainer, `💬 ${ctx.client.full_name}: ${text}`);
      return { forwarded: true };
    },
  },
];
