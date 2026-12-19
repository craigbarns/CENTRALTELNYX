import fs from 'node:fs';
import path from 'node:path';
import { normalizeE164 } from '../src/config.js';
import { SOPHIE_ASSISTANT_NAME } from '../src/telnyx/assistant-config.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const ENV_PATH = path.join(ROOT, '.env');
if (fs.existsSync(ENV_PATH) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(ENV_PATH);
}

const API_BASE = 'https://api.telnyx.com/v2';

async function telnyxRequest<T>(
  apiKey: string,
  method: string,
  endpoint: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${API_BASE}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const parsed = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error(`Telnyx ${method} ${endpoint} failed (${res.status}): ${JSON.stringify(parsed)}`);
  }
  return parsed as T;
}

async function main(): Promise<void> {
  const rawArg = process.argv[2];
  if (!rawArg) {
    console.error('Usage: npm run attach:number -- +33XXXXXXXXX (or any owned E.164 Telnyx number)');
    process.exit(1);
  }
  const phoneNumber = normalizeE164(rawArg);
  const apiKey = process.env.TELNYX_API_KEY?.trim();
  if (!apiKey) throw new Error('TELNYX_API_KEY is required');

  // Resolve Sophie assistant and its default TeXML app / connection
  let assistantId = process.env.TELNYX_ASSISTANT_ID?.trim();
  if (!assistantId) {
    const list = await telnyxRequest<{ data: Array<{ id: string; name: string }> }>(
      apiKey,
      'GET',
      '/ai/assistants',
    );
    assistantId = list.data.find((a) => a.name === SOPHIE_ASSISTANT_NAME)?.id;
  }
  if (!assistantId) {
    throw new Error('Sophie assistant not found. Run npm run setup:telnyx first.');
  }

  const assistant = await telnyxRequest<{
    id: string;
    telephony_settings?: { default_texml_app_id?: string };
  }>(apiKey, 'GET', `/ai/assistants/${assistantId}`);

  const texmlAppId = assistant.telephony_settings?.default_texml_app_id;
  if (!texmlAppId) {
    throw new Error(`Assistant ${assistantId} has no default_texml_app_id.`);
  }

  // Locate phone number on account
  const numbers = await telnyxRequest<{
    data: Array<{ id: string; phone_number: string; connection_id?: string }>;
  }>(apiKey, 'GET', `/phone_numbers?filter[phone_number]=${encodeURIComponent(phoneNumber)}`);

  const match = numbers.data.find((n) => n.phone_number === phoneNumber);
  if (!match) {
    throw new Error(
      `Phone number ${phoneNumber} not found on your Telnyx account. Purchase it in Mission Control Portal first.`,
    );
  }

  await telnyxRequest(apiKey, 'PATCH', `/phone_numbers/${match.id}`, {
    connection_id: texmlAppId,
  });

  const verified = await telnyxRequest<{
    data: { id: string; phone_number: string; connection_id?: string };
  }>(apiKey, 'GET', `/phone_numbers/${match.id}`);

  console.log(`Attached ${verified.data.phone_number} (id=${verified.data.id}) to Sophie TeXML connection ${verified.data.connection_id}.`);
  console.log('\nPour renvoyer vos appels du 06 38 51 81 37 vers Sophie quand vous etes indisponible :');
  console.log(`  Non-reponse : **61*${verified.data.phone_number}#`);
  console.log(`  Occupe      : **67*${verified.data.phone_number}#`);
  console.log(`  Injoignable : **62*${verified.data.phone_number}#`);
  console.log('  Annuler tout: ##002#');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
