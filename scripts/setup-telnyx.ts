import fs from 'node:fs';
import path from 'node:path';
import { normalizeE164 } from '../src/config.js';
import {
  buildAssistantPayload,
  SOPHIE_ASSISTANT_NAME,
} from '../src/telnyx/assistant-config.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const ENV_PATH = path.join(ROOT, '.env');
if (fs.existsSync(ENV_PATH) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(ENV_PATH);
}

const API_BASE = 'https://api.telnyx.com/v2';

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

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
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }

  if (!res.ok) {
    throw new Error(`Telnyx ${method} ${endpoint} failed (${res.status}): ${JSON.stringify(parsed)}`);
  }

  return parsed as T;
}

async function ensureMessagingProfile(apiKey: string): Promise<string> {
  const existingId = process.env.TELNYX_MESSAGING_PROFILE_ID?.trim();
  if (existingId) {
    const found = await telnyxRequest<{ data: { id: string; whitelisted_destinations?: string[] } }>(
      apiKey,
      'GET',
      `/messaging_profiles/${existingId}`,
    );
    const dests = new Set(found.data.whitelisted_destinations ?? []);
    if (!dests.has('FR')) {
      dests.add('FR');
      await telnyxRequest(apiKey, 'PATCH', `/messaging_profiles/${existingId}`, {
        whitelisted_destinations: [...dests],
      });
    }
    return existingId;
  }

  const list = await telnyxRequest<{
    data: Array<{ id: string; name: string; whitelisted_destinations?: string[] }>;
  }>(apiKey, 'GET', '/messaging_profiles?page[size]=50');

  const existing = list.data.find((p) => p.name === 'Central Taxi SMS');
  if (existing) {
    const dests = new Set(existing.whitelisted_destinations ?? []);
    if (!dests.has('FR')) {
      dests.add('FR');
      await telnyxRequest(apiKey, 'PATCH', `/messaging_profiles/${existing.id}`, {
        whitelisted_destinations: [...dests],
      });
    }
    return existing.id;
  }

  const created = await telnyxRequest<{ data: { id: string } }>(
    apiKey,
    'POST',
    '/messaging_profiles',
    {
      name: 'Central Taxi SMS',
      enabled: true,
      whitelisted_destinations: ['FR'],
    },
  );
  return created.data.id;
}

async function ensureOutboundVoiceProfileFR(apiKey: string): Promise<void> {
  const list = await telnyxRequest<{
    data: Array<{ id: string; name: string; whitelisted_destinations?: string[] }>;
  }>(apiKey, 'GET', '/outbound_voice_profiles?page[size]=20');

  const target = list.data[0];
  if (!target) return;

  const dests = new Set(target.whitelisted_destinations ?? []);
  if (!dests.has('FR')) {
    dests.add('FR');
    await telnyxRequest(apiKey, 'PATCH', `/outbound_voice_profiles/${target.id}`, {
      whitelisted_destinations: [...dests],
    });
    console.log(`Updated Outbound Voice Profile "${target.name}" (${target.id}) to allow FR.`);
  }
}

async function main(): Promise<void> {
  const apiKey = requireEnv('TELNYX_API_KEY');
  const publicBaseUrl = requireEnv('PUBLIC_BASE_URL').replace(/\/+$/, '');
  const webhookSecret = requireEnv('WEBHOOK_SECRET');
  const dispatchPhone = normalizeE164(process.env.DISPATCH_PHONE_NUMBER ?? '+33638518137');

  const rawTransfer = process.env.TRANSFER_PHONE_NUMBER?.trim();
  const rawFrom = process.env.TELNYX_FROM_NUMBER?.trim();
  const transferPhone = rawTransfer ? normalizeE164(rawTransfer) : undefined;
  const telnyxFrom = rawFrom ? normalizeE164(rawFrom) : undefined;

  if (transferPhone && transferPhone === dispatchPhone) {
    throw new Error(
      'Anti-loop guard: TRANSFER_PHONE_NUMBER must not equal DISPATCH_PHONE_NUMBER.',
    );
  }

  const transfer =
    transferPhone && telnyxFrom ? { from: telnyxFrom, to: transferPhone } : undefined;

  const messagingProfileId = await ensureMessagingProfile(apiKey);
  const pubKeyRes = await telnyxRequest<{ data: { public: string } }>(
    apiKey,
    'GET',
    '/public_key',
  );

  if (transfer) {
    await ensureOutboundVoiceProfileFR(apiKey);
  }

  const systemPrompt = fs.readFileSync(path.join(ROOT, 'prompts/sophie-system-prompt.md'), 'utf8');
  const toolAddendum = fs.readFileSync(path.join(ROOT, 'prompts/tool-addendum.md'), 'utf8');

  const model = process.env.TELNYX_AI_MODEL?.trim() || 'openai/gpt-4.1';
  const voiceId =
    process.env.TELNYX_VOICE_ID?.trim() ||
    'Telnyx.Ultra.045b0ec6-3bed-4bc8-b797-b90a7bb5b445';
  const dataRetention = (process.env.TELNYX_DATA_RETENTION ?? 'false').toLowerCase() === 'true';

  const payload = buildAssistantPayload({
    systemPrompt,
    toolAddendum,
    publicBaseUrl,
    webhookSecret,
    model,
    voiceId,
    dataRetention,
    transfer,
  });

  // Find existing assistant by explicit ID or name
  let assistantId = process.env.TELNYX_ASSISTANT_ID?.trim();
  if (!assistantId) {
    const assistants = await telnyxRequest<{ data: Array<{ id: string; name: string }> }>(
      apiKey,
      'GET',
      '/ai/assistants',
    );
    assistantId = assistants.data.find((a) => a.name === SOPHIE_ASSISTANT_NAME)?.id;
  }

  let assistantData: Record<string, unknown>;
  if (assistantId) {
    assistantData = await telnyxRequest<Record<string, unknown>>(
      apiKey,
      'POST',
      `/ai/assistants/${assistantId}`,
      payload,
    );
    console.log(`Updated existing Telnyx AI Assistant: ${assistantId}`);
  } else {
    assistantData = await telnyxRequest<Record<string, unknown>>(
      apiKey,
      'POST',
      '/ai/assistants',
      payload,
    );
    assistantId = String((assistantData.id ?? (assistantData.data as { id?: string } | undefined)?.id) ?? '');
    console.log(`Created new Telnyx AI Assistant: ${assistantId}`);
  }

  const details = await telnyxRequest<Record<string, unknown>>(
    apiKey,
    'GET',
    `/ai/assistants/${assistantId}`,
  );
  const telephony = (details.telephony_settings ?? {}) as Record<string, unknown>;

  console.log('\n=== Provisioning Summary (non-sensitive) ===');
  console.log(`TELNYX_ASSISTANT_ID=${assistantId}`);
  console.log(`TELNYX_MESSAGING_PROFILE_ID=${messagingProfileId}`);
  console.log(`TELNYX_PUBLIC_KEY=${pubKeyRes.data.public}`);
  console.log(`DEFAULT_TEXML_APP_ID=${String(telephony.default_texml_app_id ?? 'N/A')}`);
  console.log(`TRANSFER_ENABLED=${Boolean(transfer)}`);
  console.log(`DATA_RETENTION=${dataRetention}`);
  console.log(`WEBHOOK_BASE_URL=${publicBaseUrl}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
