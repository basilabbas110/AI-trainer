import crypto from 'node:crypto';
import fs from 'node:fs';
import { config } from '../config.js';

/*
 * WhatsApp Flows data-endpoint encryption (Meta spec, data_api_version 3.0):
 *  - encrypted_aes_key: RSA-OAEP (SHA-256, MGF1 SHA-256) with our 2048-bit private key → 128-bit AES key
 *  - encrypted_flow_data: AES-128-GCM with initial_vector; the 16-byte tag is appended to the ciphertext
 *  - response: AES-128-GCM with the same key and the IV with every byte flipped (XOR 0xFF),
 *    tag appended, base64, sent as text/plain
 */

export class FlowDecryptError extends Error {}

let cachedKey: crypto.KeyObject | null = null;
export function flowPrivateKey(): crypto.KeyObject | null {
  if (cachedKey) return cachedKey;
  const { privateKey, privateKeyPath, passphrase } = config.flows;
  let pem = privateKey?.includes('BEGIN') ? privateKey.replace(/\\n/g, '\n') : privateKey ? Buffer.from(privateKey, 'base64').toString('utf8') : undefined;
  if (!pem && privateKeyPath && fs.existsSync(privateKeyPath)) pem = fs.readFileSync(privateKeyPath, 'utf8');
  if (!pem) return null;
  cachedKey = crypto.createPrivateKey({ key: pem, format: 'pem', passphrase: passphrase || undefined });
  return cachedKey;
}

export type FlowRequest = { body: any; aesKey: Buffer; iv: Buffer };

export function decryptRequest(payload: { encrypted_flow_data?: string; encrypted_aes_key?: string; initial_vector?: string }, key: crypto.KeyObject): FlowRequest {
  const { encrypted_flow_data, encrypted_aes_key, initial_vector } = payload ?? {};
  if (!encrypted_flow_data || !encrypted_aes_key || !initial_vector) throw new FlowDecryptError('missing encrypted fields');
  let aesKey: Buffer;
  try {
    aesKey = crypto.privateDecrypt({ key, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(encrypted_aes_key, 'base64'));
  } catch {
    throw new FlowDecryptError('could not decrypt the AES key (public key on Meta does not match our private key?)');
  }
  const data = Buffer.from(encrypted_flow_data, 'base64');
  const iv = Buffer.from(initial_vector, 'base64');
  try {
    const decipher = crypto.createDecipheriv(`aes-${aesKey.length * 8}-gcm` as crypto.CipherGCMTypes, aesKey, iv);
    decipher.setAuthTag(data.subarray(-16));
    const json = Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString('utf8');
    return { body: JSON.parse(json), aesKey, iv };
  } catch {
    throw new FlowDecryptError('could not decrypt the flow data');
  }
}

export function encryptResponse(response: unknown, aesKey: Buffer, iv: Buffer): string {
  const flipped = Buffer.from(iv.map((b) => b ^ 0xff));
  const cipher = crypto.createCipheriv(`aes-${aesKey.length * 8}-gcm` as crypto.CipherGCMTypes, aesKey, flipped);
  return Buffer.concat([cipher.update(JSON.stringify(response), 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

/** Meta signs endpoint requests with the app secret (X-Hub-Signature-256: sha256=<hex>). */
export function verifyFlowSignature(raw: string, header: string | undefined): boolean {
  const secret = config.whatsapp.appSecret;
  if (!secret) return true; // not configured (development only)
  if (!header?.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const got = header.slice(7);
  return got.length === expected.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

// ------------------------------------------------------------------ flow tokens
// The flow_token we put in each Flow message identifies the trainer to the endpoint:
// crm.<trainerId>.<expiryEpochSeconds>.<hmac>. The endpoint never trusts a trainer id it didn't sign.

const sign = (v: string) => crypto.createHmac('sha256', config.internalSecret).update(v).digest('base64url').slice(0, 32);

export function makeFlowToken(trainerId: string, hours = 24) {
  const exp = Math.floor(Date.now() / 1000) + hours * 3600;
  return `crm.${trainerId}.${exp}.${sign(`${trainerId}.${exp}`)}`;
}

export function readFlowToken(token: string | undefined): string | null {
  const m = token?.match(/^crm\.([0-9a-f-]{36})\.(\d+)\.([\w-]+)$/i);
  if (!m) return null;
  const [, trainerId, exp, sig] = m;
  if (Number(exp) < Date.now() / 1000) return null;
  const expected = sign(`${trainerId}.${exp}`);
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)) ? trainerId : null;
}
