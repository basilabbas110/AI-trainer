/*
 * WhatsApp Flows setup (Meta Cloud API).  Run from server/:
 *   npx tsx --env-file=../.env scripts/flows-setup.ts            # key pair + create/update the Flow as DRAFT
 *   npx tsx --env-file=../.env scripts/flows-setup.ts --publish  # ...and publish it
 *
 * Needs in .env: WHATSAPP_TOKEN (system user token with whatsapp_business_management +
 * whatsapp_business_messaging), WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_BUSINESS_ACCOUNT_ID,
 * PUBLIC_SERVER_URL (public HTTPS URL of this server). Prints WHATSAPP_CRM_FLOW_ID to add to .env.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const env = (k: string) => process.env[k] || '';
const API = `https://graph.facebook.com/${env('WHATSAPP_API_VERSION') || 'v21.0'}`;
const token = env('WHATSAPP_TOKEN');
const phoneId = env('WHATSAPP_PHONE_NUMBER_ID');
const waba = env('WHATSAPP_BUSINESS_ACCOUNT_ID');
const publicUrl = env('PUBLIC_SERVER_URL').replace(/\/+$/, '');
const keyPath = env('WHATSAPP_FLOW_PRIVATE_KEY_PATH') || '.secrets/flow_private.pem';
const publish = process.argv.includes('--publish');

async function graph(method: string, url: string, body?: BodyInit, headers: Record<string, string> = {}) {
  const res = await fetch(`${API}/${url}`, { method, body, headers: { Authorization: `Bearer ${token}`, ...headers } });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${url}: ${json?.error?.message ?? res.statusText}${json?.error?.error_user_msg ? ` – ${json.error.error_user_msg}` : ''}`);
  return json;
}

// 1. Key pair (2048-bit RSA). The private key stays on this server; Meta gets the public key.
let publicPem: string;
if (fs.existsSync(keyPath)) {
  publicPem = crypto.createPublicKey(fs.readFileSync(keyPath, 'utf8')).export({ type: 'spki', format: 'pem' }).toString();
  console.log(`✓ Using existing private key ${keyPath}`);
} else {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  fs.writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  console.log(`✓ Generated a new RSA key pair; private key saved to ${keyPath} (never commit or share it)`);
}

const missing = [['WHATSAPP_TOKEN', token], ['WHATSAPP_PHONE_NUMBER_ID', phoneId], ['WHATSAPP_BUSINESS_ACCOUNT_ID', waba]].filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.log(`\n✗ Meta Cloud API not configured: set ${missing.join(', ')} in .env, then run this again.`);
  process.exit(1);
}
if (!publicUrl.startsWith('https://')) {
  console.log('\n✗ PUBLIC_SERVER_URL must be the public https:// address of this server (Meta calls /flows/endpoint on it).');
  process.exit(1);
}

// 2. Upload the public key for this phone number.
await graph('POST', `${phoneId}/whatsapp_business_encryption`, new URLSearchParams({ business_public_key: publicPem }), { 'Content-Type': 'application/x-www-form-urlencoded' });
const status = await graph('GET', `${phoneId}/whatsapp_business_encryption`);
console.log(`✓ Public key uploaded (signature status: ${status?.business_public_key_signature_status ?? 'unknown'})`);

// 3. Create or update the Flow, with our endpoint.
const endpoint = `${publicUrl}/flows/endpoint`;
let flowId = env('WHATSAPP_CRM_FLOW_ID');
if (!flowId) {
  const created = await graph('POST', `${waba}/flows`, JSON.stringify({ name: 'Trainer CRM', categories: ['OTHER'], endpoint_uri: endpoint }), { 'Content-Type': 'application/json' });
  flowId = created.id;
  console.log(`✓ Created Flow ${flowId}`);
} else {
  await graph('POST', flowId, JSON.stringify({ endpoint_uri: endpoint }), { 'Content-Type': 'application/json' });
  console.log(`✓ Flow ${flowId}: endpoint set to ${endpoint}`);
}

// 4. Upload the Flow JSON and show Meta's validation result.
const form = new FormData();
form.append('file', new Blob([fs.readFileSync('flows/crm.flow.json')], { type: 'application/json' }), 'flow.json');
form.append('name', 'flow.json');
form.append('asset_type', 'FLOW_JSON');
const upload = await graph('POST', `${flowId}/assets`, form);
const errors = upload.validation_errors ?? [];
if (errors.length) {
  console.log(`✗ Meta reported ${errors.length} validation error(s):`);
  for (const e of errors) console.log(`  - ${e.error ?? e.error_type}: ${e.message ?? ''} ${e.pointers ? JSON.stringify(e.pointers) : ''}`);
  process.exit(1);
}
console.log('✓ Flow JSON uploaded with no validation errors');

// 5. Health and (optionally) publish.
const info = await graph('GET', `${flowId}?fields=name,status,health_status,validation_errors,preview.invalidate(false)`);
console.log(`  status: ${info.status}; preview: ${info.preview?.preview_url ?? 'n/a'}`);
if (info.health_status?.can_send_message && info.health_status.can_send_message !== 'AVAILABLE') {
  console.log('  health:', JSON.stringify(info.health_status));
}
if (publish) {
  await graph('POST', `${flowId}/publish`);
  console.log('✓ Published');
}
console.log(`\nAdd to .env:\n  WHATSAPP_CRM_FLOW_ID=${flowId}\n  WHATSAPP_FLOW_MODE=${publish ? 'published' : 'draft'}`);
