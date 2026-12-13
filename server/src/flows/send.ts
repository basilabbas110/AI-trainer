import { config } from '../config.js';
import { logOutbound } from '../services.js';
import { sendFlow } from '../whatsapp.js';
import { flowPrivateKey, makeFlowToken } from './crypto.js';
import { flowReply } from './endpoint.js';

/** Flows run only on the Meta Cloud API, with a created Flow and our private key in place. */
export function flowsEnabled() {
  try {
    return config.whatsapp.provider === 'meta' && !!config.flows.crmFlowId && !!flowPrivateKey();
  } catch {
    return false;
  }
}

/**
 * Sends the "Trainer CRM" Flow. Without a client it opens on HOME (the endpoint builds it
 * on INIT); with a client it deep-links straight to that client's profile screen.
 */
export async function sendCrmFlow(trainer: any, phone: string, opts: { clientId?: string; body?: string } = {}) {
  const token = makeFlowToken(trainer.id);
  let ids: string[];
  if (opts.clientId) {
    const r: any = await flowReply(trainer, { action: 'data_exchange', data: { go: 'client', client_id: opts.clientId }, flow_token: token });
    ids = await sendFlow(phone, {
      flowId: config.flows.crmFlowId!, token, mode: config.flows.mode, cta: 'Open profile',
      action: 'navigate', screen: r.screen, data: r.data,
      header: 'Client profile', body: opts.body ?? 'Tap *Open profile* for details, records and actions.',
    });
  } else {
    ids = await sendFlow(phone, {
      flowId: config.flows.crmFlowId!, token, mode: config.flows.mode, cta: 'Open CRM',
      header: 'Trainer CRM', body: opts.body ?? 'Clients, payments, sessions, workouts, diet and progress — tap *Open CRM*.',
      footer: 'Link valid for 24 hours',
    });
  }
  await logOutbound(trainer.id, opts.clientId ?? null, phone, `[Flow: Trainer CRM${opts.clientId ? ' · client profile' : ''}]`, ids);
  return ids;
}
