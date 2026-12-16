function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}
const optional = (name: string) => process.env[name] || undefined;

const PROVIDER = ((process.env.WHATSAPP_PROVIDER ?? 'meta').trim().toLowerCase() === 'whapi' ? 'whapi' : 'meta') as 'whapi' | 'meta';
if (PROVIDER === 'whapi' && !process.env.WHAPI_TOKEN) throw new Error('WHATSAPP_PROVIDER=whapi needs WHAPI_TOKEN');

export const config = {
  port: Number(process.env.PORT ?? 8080),
  publicServerUrl: optional('PUBLIC_SERVER_URL') ?? 'http://localhost:8080',
  dashboardUrl: optional('DASHBOARD_URL') ?? 'http://localhost:5173',
  internalSecret: required('INTERNAL_SECRET'), // signs OAuth state; any long random string

  supabase: {
    url: required('SUPABASE_URL'),
    serviceRoleKey: required('SUPABASE_SERVICE_ROLE_KEY'),
  },

  openai: {
    apiKey: required('OPENAI_API_KEY'),
    // Any OpenAI-compatible API, e.g. Groq: https://api.groq.com/openai/v1
    baseURL: optional('OPENAI_BASE_URL'),
    model: optional('OPENAI_MODEL') ?? 'gpt-4.1',
    transcribeModel: optional('OPENAI_TRANSCRIBE_MODEL') ?? (/groq\.com/.test(process.env.OPENAI_BASE_URL ?? '') ? 'whisper-large-v3-turbo' : 'gpt-4o-mini-transcribe'),
  },

  // WHATSAPP_PROVIDER=meta (default, official Cloud API) or whapi (Whapi.Cloud).
  // Meta: the short names (VERIFY_TOKEN, PHONE_NUMBER_ID, APP_SECRET) are preferred;
  // the older WHATSAPP_* names still work.
  whapi: {
    token: optional('WHAPI_TOKEN'),
    apiUrl: (optional('WHAPI_API_URL') ?? 'https://gate.whapi.cloud').replace(/\/+$/, ''),
    // Whapi does not sign webhooks: put ?secret=<this> on the webhook URL set in the Whapi panel.
    webhookSecret: optional('WHAPI_WEBHOOK_SECRET'),
  },

  whatsapp: {
    provider: PROVIDER,
    token: PROVIDER === 'meta' ? required('WHATSAPP_TOKEN') : optional('WHATSAPP_TOKEN') ?? '',
    // Meta: the phone number id. Whapi: only used as the "to" number in the message log.
    phoneNumberId: optional('PHONE_NUMBER_ID') ?? (PROVIDER === 'meta' ? required('WHATSAPP_PHONE_NUMBER_ID') : optional('WHATSAPP_PHONE_NUMBER_ID') ?? 'whapi'),
    verifyToken: optional('VERIFY_TOKEN') ?? optional('WHATSAPP_VERIFY_TOKEN') ?? '',
    appSecret: optional('APP_SECRET') ?? optional('WHATSAPP_APP_SECRET'),
    apiVersion: optional('WHATSAPP_API_VERSION') ?? 'v25.0',
    // Approved message templates for messages sent outside the 24-hour window.
    // Each template takes the full reminder text as its single {{1}} body parameter.
    reminderTemplate: optional('WHATSAPP_REMINDER_TEMPLATE'),
    templateLanguage: optional('WHATSAPP_TEMPLATE_LANGUAGE') ?? 'en',
  },

  // WhatsApp Flows (Meta Cloud API only). See server/flows/README.md.
  flows: {
    businessAccountId: optional('WHATSAPP_BUSINESS_ACCOUNT_ID') ?? optional('WABA_ID'),
    crmFlowId: optional('WHATSAPP_CRM_FLOW_ID'),
    mode: (optional('WHATSAPP_FLOW_MODE') ?? 'published') as 'draft' | 'published',
    privateKey: optional('WHATSAPP_FLOW_PRIVATE_KEY'), // PEM (\n-escaped) or base64 of the PEM
    privateKeyPath: optional('WHATSAPP_FLOW_PRIVATE_KEY_PATH') ?? '.secrets/flow_private.pem',
    passphrase: optional('WHATSAPP_FLOW_PRIVATE_KEY_PASSPHRASE'),
  },

  stripe: {
    secretKey: optional('STRIPE_SECRET_KEY'),
    webhookSecret: optional('STRIPE_WEBHOOK_SECRET'),
  },

  google: {
    clientId: optional('GOOGLE_CLIENT_ID'),
    clientSecret: optional('GOOGLE_CLIENT_SECRET'),
  },

  // Exercise videos received on WhatsApp. Duration is checked by the video worker (ffprobe).
  video: {
    maxBytes: Number(process.env.MAX_VIDEO_MB ?? 64) * 1048576,
    maxSeconds: Number(process.env.MAX_VIDEO_UPLOAD_SECONDS ?? 180),
    // The video worker's /wake URL (e.g. https://ai-trainer-video-worker-xxxx.a.run.app/wake on Google Cloud Run).
    // Called when a video is queued, so the worker starts right away.
    workerWakeUrl: optional('VIDEO_WORKER_WAKE_URL'),
    // Must equal the worker's WORKER_SECRET.
    workerWakeToken: optional('VIDEO_WORKER_WAKE_TOKEN'),
    // Worker on GitHub Actions: a fine-grained token with "Actions: read and write" on the repo,
    // and the repo as owner/name. The server starts .github/workflows/video-worker.yml per video.
    githubToken: optional('VIDEO_WORKER_GITHUB_TOKEN'),
    githubRepo: optional('VIDEO_WORKER_GITHUB_REPO'),
    githubWorkflow: optional('VIDEO_WORKER_GITHUB_WORKFLOW') ?? 'video-worker.yml',
    githubRef: optional('VIDEO_WORKER_GITHUB_REF') ?? 'main',
    // Ping the worker this often (only useful for hosts that sleep, e.g. Hugging Face; 0 = off).
    workerKeepAliveHours: Number(process.env.VIDEO_WORKER_KEEPALIVE_HOURS ?? 0),
  },

  remindersEnabled: (process.env.REMINDERS_ENABLED ?? 'true') !== 'false',
  // A number the bot doesn't know gets its own client profile and onboarding (single-trainer bots only).
  autoCreateClients: (process.env.AUTO_CREATE_CLIENTS ?? 'true') !== 'false',
};
