import Stripe from 'stripe';
import { config } from './config.js';
import { db, must } from './clients.js';
import { sendText } from './whatsapp.js';
import { fmtMoney } from './time.js';

export const stripe = config.stripe.secretKey ? new Stripe(config.stripe.secretKey) : null;

// Currencies Stripe treats as zero-decimal (amount is not multiplied by 100)
const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const toMinor = (amount: number, currency: string) =>
  ZERO_DECIMAL.has(currency.toUpperCase()) ? Math.round(amount) : Math.round(amount * 100);

/**
 * Creates a pending payment (and optional session package) plus a Stripe Checkout link.
 * The webhook marks it paid when the client completes checkout.
 */
export async function createPaymentLink(opts: {
  trainer: any;
  client: any;
  amount: number;
  currency: string;
  description: string;
  sessions?: number;
}) {
  if (!stripe) throw new Error('Stripe is not configured on the server (STRIPE_SECRET_KEY).');
  const { trainer, client, amount, currency, description, sessions } = opts;

  let packageId: string | null = null;
  if (sessions) {
    // Package becomes active only when paid; created as 'cancelled' placeholder until then.
    const pkg = must(
      await db
        .from('session_packages')
        .insert({
          trainer_id: trainer.id,
          client_id: client.id,
          name: `${sessions}-session pack`,
          sessions_total: sessions,
          price: amount,
          currency,
          status: 'cancelled',
        })
        .select('id')
        .single(),
    );
    packageId = pkg.id;
  }

  const payment = must(
    await db
      .from('payments')
      .insert({
        trainer_id: trainer.id,
        client_id: client.id,
        package_id: packageId,
        amount,
        currency,
        status: 'pending',
        method: 'stripe_link',
        notes: description,
      })
      .select('id')
      .single(),
  );

  const session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: currency.toLowerCase(),
            unit_amount: toMinor(amount, currency),
            product_data: { name: description },
          },
        },
      ],
      customer_email: client.email ?? undefined,
      metadata: { payment_id: payment.id, trainer_id: trainer.id, client_id: client.id },
      payment_intent_data: { metadata: { payment_id: payment.id } },
      success_url: `${config.dashboardUrl}/paid`,
      cancel_url: `${config.dashboardUrl}/paid?cancelled=1`,
    },
    trainer.stripe_account_id ? { stripeAccount: trainer.stripe_account_id } : undefined,
  );

  await db
    .from('payments')
    .update({ stripe_payment_link_id: session.id, stripe_checkout_url: session.url })
    .eq('id', payment.id);

  return { payment_id: payment.id, url: session.url };
}

export async function handleStripeWebhook(rawBody: string, signature: string | undefined) {
  if (!stripe || !config.stripe.webhookSecret) throw new Error('Stripe webhook not configured');
  const event = stripe.webhooks.constructEvent(rawBody, signature ?? '', config.stripe.webhookSecret);

  if (event.type === 'checkout.session.completed') {
    const s = event.data.object as Stripe.Checkout.Session;
    const paymentId = s.metadata?.payment_id;
    if (!paymentId || s.payment_status !== 'paid') return;
    await markPaid(paymentId, typeof s.payment_intent === 'string' ? s.payment_intent : s.payment_intent?.id);
  }
}

async function markPaid(paymentId: string, intentId?: string) {
  const { data: p } = await db
    .from('payments')
    .select('*, clients(full_name), trainers(whatsapp_number)')
    .eq('id', paymentId)
    .maybeSingle();
  if (!p || p.status === 'paid') return;

  await db
    .from('payments')
    .update({ status: 'paid', paid_at: new Date().toISOString(), method: 'card', stripe_payment_intent_id: intentId ?? null })
    .eq('id', paymentId);
  if (p.package_id) await db.from('session_packages').update({ status: 'active' }).eq('id', p.package_id);
  await db.from('reminders').update({ status: 'cancelled' }).eq('payment_id', paymentId).eq('status', 'pending');

  const trainerPhone = (p as any).trainers?.whatsapp_number;
  if (trainerPhone) {
    await sendText(trainerPhone, `💳 ${(p as any).clients?.full_name} paid ${fmtMoney(p.amount, p.currency)} by card.`).catch(() => {});
  }
}
