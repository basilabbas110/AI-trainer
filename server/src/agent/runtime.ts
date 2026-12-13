import type OpenAI from 'openai';
import { config } from '../config.js';
import { db, openai } from '../clients.js';

export type Ctx = {
  trainer: any; // trainers row
  client?: any; // set when the sender is a client
  phone: string; // sender, E.164
  messageId?: string; // whatsapp_messages.id of the inbound message (for the audit log)
  interactiveSent?: boolean; // a tool already sent an interactive card; skip the text reply
};

export type Tool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  handler: (args: any, ctx: Ctx) => Promise<unknown>;
};

/** Builds a JSON-schema object for tool parameters. */
export function schema(properties: Record<string, unknown>, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}

type Turn = { role: 'user' | 'assistant'; content: string; at: string };

const MAX_TURNS = 24; // user+assistant messages kept as memory
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // forget the thread after 12h of silence
const MAX_STEPS = 10; // tool-calling iterations per inbound message

async function loadHistory(phone: string): Promise<Turn[]> {
  const { data } = await db.from('agent_sessions').select('messages, updated_at').eq('phone', phone).maybeSingle();
  if (!data) return [];
  if (Date.now() - new Date(data.updated_at).getTime() > SESSION_TTL_MS) return [];
  return (data.messages as Turn[]) ?? [];
}

async function saveHistory(phone: string, ctx: Ctx, role: 'trainer' | 'client', turns: Turn[]) {
  await db.from('agent_sessions').upsert({
    phone,
    role,
    trainer_id: ctx.trainer.id,
    client_id: ctx.client?.id ?? null,
    messages: turns.slice(-MAX_TURNS),
    updated_at: new Date().toISOString(),
  });
}

/**
 * Adds a message the bot sent on its own (onboarding welcome, automatic session
 * summary) to the conversation memory, so the next reply ("yes", "send it") has context.
 */
export async function rememberOutbound(phone: string, ctx: Ctx, role: 'trainer' | 'client', text: string) {
  const history = await loadHistory(phone);
  await saveHistory(phone, ctx, role, [...history, { role: 'assistant', content: text, at: new Date().toISOString() }]);
}

/** Records a turn handled without the model (menu taps), so follow-ups like "add a note for her" have context. */
export async function rememberExchange(phone: string, ctx: Ctx, role: 'trainer' | 'client', userText: string, assistantText: string) {
  const history = await loadHistory(phone);
  const at = new Date().toISOString();
  await saveHistory(phone, ctx, role, [...history, { role: 'user', content: userText, at }, { role: 'assistant', content: assistantText, at }]);
}

/**
 * Runs one conversational turn: the model may call tools repeatedly before replying.
 * Only user/assistant text is persisted as memory; tool calls are logged to agent_actions.
 */
export async function runAgent(opts: {
  role: 'trainer' | 'client';
  system: string;
  tools: Tool[];
  ctx: Ctx;
  userText: string;
}): Promise<string> {
  const { role, system, tools, ctx, userText } = opts;
  const history = await loadHistory(ctx.phone);

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: system },
    ...history.map((t) => ({ role: t.role, content: t.content }) as const),
    { role: 'user', content: userText },
  ];
  const toolDefs: OpenAI.Chat.Completions.ChatCompletionTool[] = tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
  const byName = new Map(tools.map((t) => [t.name, t]));

  let reply = '';
  for (let step = 0; step < MAX_STEPS; step++) {
    const completion = await openai.chat.completions.create({
      model: config.openai.model,
      messages,
      tools: toolDefs,
      temperature: 0.2,
    });
    const msg = completion.choices[0].message;
    // Only the standard fields: some OpenAI-compatible providers (e.g. Groq) add a
    // `reasoning` field to replies and reject it when it is sent back.
    messages.push({
      role: 'assistant',
      content: msg.content ?? '',
      ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}),
    } as OpenAI.Chat.Completions.ChatCompletionMessageParam);

    const calls = (msg.tool_calls ?? []).filter((c: any) => c.type === 'function') as any[];
    if (!calls.length) {
      reply = msg.content?.trim() ?? '';
      break;
    }

    for (const call of calls) {
      const tool = byName.get(call.function.name);
      let output: unknown;
      let success = true;
      let error: string | undefined;
      let args: any = {};
      try {
        args = JSON.parse(call.function.arguments || '{}');
        if (!tool) throw new Error(`Unknown tool ${call.function.name}`);
        output = await tool.handler(args, ctx);
      } catch (e: any) {
        success = false;
        error = e?.message ?? String(e);
        output = { error };
      }
      await db.from('agent_actions').insert({
        trainer_id: ctx.trainer.id,
        message_id: ctx.messageId ?? null,
        tool: call.function.name,
        input: args,
        output: (output ?? null) as any,
        success,
        error: error ?? null,
      });
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output ?? { ok: true }).slice(0, 20000) });
    }
  }

  if (!reply) reply = "Sorry, I couldn't finish that. Could you rephrase it?";
  reply = toWhatsApp(reply);
  const at = new Date().toISOString();
  await saveHistory(ctx.phone, ctx, role, [
    ...history,
    { role: 'user', content: userText, at },
    { role: 'assistant', content: reply, at },
  ]);
  return reply;
}

/** Models often answer in Markdown; WhatsApp uses *bold*, _italic_ and no headings. */
export function toWhatsApp(text: string) {
  return text
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '_$1_')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/\*\*/g, '*');
}

/** One-shot JSON completion helper (workout plans, summaries). */
export async function completeJSON<T>(system: string, user: string): Promise<T> {
  const r = await openai.chat.completions.create({
    model: config.openai.model,
    response_format: { type: 'json_object' },
    temperature: 0.4,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  });
  return JSON.parse(r.choices[0].message.content ?? '{}') as T;
}

export async function completeText(system: string, user: string): Promise<string> {
  const r = await openai.chat.completions.create({
    model: config.openai.model,
    temperature: 0.4,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  });
  return r.choices[0].message.content?.trim() ?? '';
}
