import { db, must } from '../clients.js';
import { logOutbound, notifyTrainer } from '../services.js';
import { nowContext } from '../time.js';
import { sendTextOrTemplate, sendButtons } from '../whatsapp.js';
import { rememberOutbound, schema, type Tool } from './runtime.js';

/*
 * Client onboarding over WhatsApp: consent first, then profile, goals and
 * limitations, then the trainer gets a summary. State lives in clients.consent_details:
 *   onboarding_started_at · consent_declined_at · onboarding_completed_at
 */

export const CONSENT_VERSION = 'whatsapp-v1';

/** True while the client still has to go through (or finish) onboarding. */
export function needsOnboarding(client: any) {
  const s = client.consent_details ?? {};
  if (s.consent_declined_at) return false;
  if (!client.consent_given_at) return true;
  return Boolean(s.onboarding_started_at && !s.onboarding_completed_at);
}

function welcomeText(trainer: any, client: any) {
  const coach = trainer.business_name ?? trainer.full_name;
  return [
    `Hi ${client.full_name.split(' ')[0]}! 👋 I'm the WhatsApp assistant for *${coach}*.`,
    '',
    'Before we start, I have a few quick questions so your training can be tailored to you.',
    '',
    `*Privacy:* your profile, progress records and any exercise videos you or your trainer share are stored privately and used only by ${trainer.full_name} for your coaching. Videos may be analysed automatically to give technique feedback. You can ask for your data to be deleted at any time.`,
    '',
    'Do you agree? Reply *YES* to continue or *NO* to decline.',
  ].join('\n');
}

/** Sends the welcome + consent question and records that onboarding started. */
export async function startOnboarding(trainer: any, client: any) {
  if (!client.phone) throw new Error(`${client.full_name} has no WhatsApp number on file. Add it first.`);
  const details = { ...(client.consent_details ?? {}), onboarding_started_at: new Date().toISOString() };
  delete details.onboarding_completed_at;
  delete details.consent_declined_at;
  await db.from('clients').update({ consent_details: details }).eq('id', client.id);
  const text = welcomeText(trainer, client);
  // Consent as two reply buttons; the tapped title ("Yes, I agree") reaches the onboarding agent as text.
  const ids = await sendButtons(client.phone, {
    body: text.replace('Reply *YES* to continue or *NO* to decline.', 'Tap a button below (or reply YES / NO).'),
    buttons: [{ id: 'consent_yes', title: '✅ Yes, I agree' }, { id: 'consent_no', title: 'No, thanks' }],
  }).catch(() => sendTextOrTemplate(client.phone, text));
  await logOutbound(trainer.id, client.id, client.phone, text, ids);
  await rememberOutbound(client.phone, { trainer, client, phone: client.phone }, 'client', text);
  return { sent: true };
}

export function onboardingPrompt(trainer: any, client: any) {
  const consented = Boolean(client.consent_given_at);
  return `You are onboarding ${client.full_name}, a new client of personal trainer ${trainer.full_name}${trainer.business_name ? ` (${trainer.business_name})` : ''}, over WhatsApp.

${nowContext(trainer.timezone)}

Status: consent ${consented ? 'GIVEN' : 'NOT YET GIVEN'}.

Steps:
0. ${client.consent_details?.created_from === 'whatsapp' && !consented ? 'This person just messaged for the first time; a profile was created for them. Greet them warmly, say you are the assistant of their trainer and briefly answer anything they asked, then go to consent.' : 'Continue where the conversation left off.'}
1. Consent. ${consented ? 'Done.' : 'If the client has not clearly agreed yet, briefly explain that their profile, progress and exercise videos are stored privately for their trainer and can be deleted on request, and ask them to reply YES or NO. When they answer, call record_consent. Do not ask or store anything else before consent.'}
2. Ask, a few questions at a time and in a friendly tone:
   - main goals (e.g. lose fat, get stronger, run 10k) and any target date
   - training experience (beginner / intermediate / advanced)
   - injuries, pain or physical limitations
   - equipment they can use (gym, dumbbells at home, none…)
   - date of birth and e-mail (optional; the e-mail gives them access to their client portal)
   ${client.consent_details?.created_from === 'whatsapp' ? `- their full name (their profile currently says "${client.full_name}", taken from WhatsApp)` : ''}
   Call save_profile as answers come in. Skipping a question is fine.
3. When the questions are covered (or the client wants to stop), call complete_onboarding and tell them their trainer has their details.

Rules: never give medical advice; for pain or injury, note it and say the trainer will follow up. Keep messages short and WhatsApp-formatted (*bold*, simple lines).`;
}

const str = (description: string) => ({ type: 'string', description });

export const onboardingTools: Tool[] = [
  {
    name: 'record_consent',
    description: 'Record the client\'s answer to the data and video processing consent question.',
    parameters: schema({ agreed: { type: 'boolean', description: 'true if the client agreed (YES)' } }, ['agreed']),
    handler: async ({ agreed }, ctx) => {
      const details = { ...(ctx.client.consent_details ?? {}) };
      if (agreed) {
        details.consent_version = CONSENT_VERSION;
        details.consent_method = 'whatsapp';
        details.onboarding_started_at ??= new Date().toISOString();
        must(await db.from('clients').update({ consent_given_at: new Date().toISOString(), consent_details: details }).eq('id', ctx.client.id).select('id').single());
        ctx.client.consent_given_at = new Date().toISOString();
        ctx.client.consent_details = details;
        return { consent: 'given', next: 'Ask the onboarding questions.' };
      }
      details.consent_declined_at = new Date().toISOString();
      await db.from('clients').update({ consent_details: details }).eq('id', ctx.client.id);
      await notifyTrainer(ctx.trainer, `⚠️ *${ctx.client.full_name}* declined data and video processing consent during onboarding.`);
      return { consent: 'declined', next: 'Thank them and say their trainer will be in touch.' };
    },
  },
  {
    name: 'save_profile',
    description: 'Save onboarding answers to the client profile. Only after consent.',
    parameters: schema({
      full_name: str('The client\'s full name, as they gave it'),
      goals: { type: 'array', items: { type: 'string' }, description: 'Goals in the client\'s words, one per item' },
      experience_level: { type: 'string', enum: ['beginner', 'intermediate', 'advanced'] },
      physical_limitations: str('Injuries, pain or limitations'),
      available_equipment: { type: 'array', items: { type: 'string' } },
      date_of_birth: str('YYYY-MM-DD'),
      email: str('E-mail address'),
      gender: str('Gender, if the client shared it'),
    }),
    handler: async ({ goals, ...fields }, ctx) => {
      if (!ctx.client.consent_given_at) return { error: 'Consent first: ask the client to reply YES or NO.' };
      const patch = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== ''));
      if (Object.keys(patch).length) must(await db.from('clients').update(patch).eq('id', ctx.client.id).select('id').single());
      let added = 0;
      if (goals?.length) {
        const { data: existing } = await db.from('goals').select('title').eq('client_id', ctx.client.id);
        const have = new Set((existing ?? []).map((g: any) => g.title.toLowerCase()));
        const fresh = (goals as string[]).map((g) => g.trim()).filter((g) => g && !have.has(g.toLowerCase()));
        if (fresh.length) await db.from('goals').insert(fresh.map((title) => ({ trainer_id: ctx.trainer.id, client_id: ctx.client.id, title })));
        added = fresh.length;
      }
      return { saved: Object.keys(patch), goals_added: added };
    },
  },
  {
    name: 'complete_onboarding',
    description: 'Finish onboarding and send the trainer a summary of the new client.',
    parameters: schema({ summary: str('2-4 line summary of what the client shared') }, ['summary']),
    handler: async ({ summary }, ctx) => {
      const details = { ...(ctx.client.consent_details ?? {}), onboarding_completed_at: new Date().toISOString() };
      await db.from('clients').update({ consent_details: details }).eq('id', ctx.client.id);
      await notifyTrainer(ctx.trainer, `🆕 *${ctx.client.full_name}* finished onboarding.\n${summary}\n\nTheir answers are in the client folder.`);
      return { completed: true };
    },
  },
];
