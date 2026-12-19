import fs from 'node:fs';
import path from 'node:path';
import { SOPHIE_ASSISTANT_NAME } from '../src/telnyx/assistant-config.js';
import { buildVapiAssistantPayload } from '../src/vapi/assistant-config.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const ENV_PATH = path.join(ROOT, '.env');
if (fs.existsSync(ENV_PATH) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(ENV_PATH);
}

const VAPI_BASE = 'https://api.vapi.ai';

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function vapiRequest<T>(
  apiKey: string,
  method: string,
  endpoint: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${VAPI_BASE}${endpoint}`, {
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
    throw new Error(`Vapi ${method} ${endpoint} failed (${res.status}): ${JSON.stringify(parsed)}`);
  }

  return parsed as T;
}

async function ensureServerCredential(apiKey: string, webhookSecret: string): Promise<string | undefined> {
  const credName = 'Central Taxi Railway Webhook';
  const existingList = await vapiRequest<Array<{ id: string; name?: string }>>(
    apiKey,
    'GET',
    '/credential',
  );
  const existing = existingList.find((c) => c.name === credName);
  if (existing) {
    await vapiRequest(apiKey, 'PATCH', `/credential/${existing.id}`, {
      name: credName,
      authenticationPlan: {
        type: 'api-key',
        headerName: 'X-Vapi-Secret',
        apiKey: webhookSecret,
      },
    }).catch(async () => {
      // Fallback: keep existing credential if PATCH schema differs
    });
    return existing.id;
  }

  try {
    const created = await vapiRequest<{ id: string }>(apiKey, 'POST', '/credential', {
      provider: 'custom-credential',
      name: credName,
      authenticationPlan: {
        type: 'api-key',
        headerName: 'X-Vapi-Secret',
        apiKey: webhookSecret,
      },
    });
    return created.id;
  } catch {
    // Fallback to bearer-style custom credential with custom header if Vapi expects bearer plan
    try {
      const created = await vapiRequest<{ id: string }>(apiKey, 'POST', '/credential', {
        provider: 'custom-credential',
        name: credName,
        authenticationPlan: {
          type: 'bearer',
          token: webhookSecret,
          headerName: 'X-Vapi-Secret',
          bearerPrefixEnabled: false,
        },
      });
      return created.id;
    } catch (err) {
      console.warn('Warning: could not create Vapi custom-credential, falling back to inline server.headers:', err instanceof Error ? err.message : String(err));
      return undefined;
    }
  }
}

async function main(): Promise<void> {
  const apiKey = requireEnv('VAPI_PRIVATE_KEY');
  const publicBaseUrl = requireEnv('PUBLIC_BASE_URL').replace(/\/+$/, '');
  const webhookSecret = requireEnv('WEBHOOK_SECRET');

  const systemPrompt = fs.readFileSync(path.join(ROOT, 'prompts/sophie-system-prompt.md'), 'utf8');
  const toolAddendum = fs.readFileSync(path.join(ROOT, 'prompts/vapi-addendum.md'), 'utf8');

  const serverCredentialId = await ensureServerCredential(apiKey, webhookSecret);

  const payload = buildVapiAssistantPayload({
    systemPrompt,
    toolAddendum,
    publicBaseUrl,
    serverCredentialId,
    model: process.env.VAPI_AI_MODEL?.trim() || 'gpt-4.1',
    voiceId: process.env.VAPI_VOICE_ID?.trim() || '65b25c5d-ff07-4687-a04c-da2f43ef6fa9',
    recordingEnabled: (process.env.VAPI_RECORDING_ENABLED ?? 'false').toLowerCase() === 'true',
  });

  // If no custom-credential was created, inject X-Vapi-Secret directly in server.headers
  if (!serverCredentialId) {
    const server = payload.server as Record<string, unknown>;
    server.headers = { 'X-Vapi-Secret': webhookSecret };
    const model = payload.model as { tools?: Array<{ server?: Record<string, unknown> }> };
    for (const tool of model.tools ?? []) {
      if (tool.server) {
        tool.server.headers = { 'X-Vapi-Secret': webhookSecret };
      }
    }
  }

  // Find existing Sophie assistant (never touch unrelated assistants like Johanna)
  const assistants = await vapiRequest<Array<{ id: string; name?: string }>>(
    apiKey,
    'GET',
    '/assistant',
  );
  let assistantId =
    process.env.VAPI_ASSISTANT_ID?.trim() ||
    assistants.find((a) => a.name === SOPHIE_ASSISTANT_NAME)?.id;

  if (assistantId) {
    await vapiRequest(apiKey, 'PATCH', `/assistant/${assistantId}`, payload);
    console.log(`Updated existing Vapi assistant: ${assistantId}`);
  } else {
    const created = await vapiRequest<{ id: string }>(apiKey, 'POST', '/assistant', payload);
    assistantId = created.id;
    console.log(`Created new Vapi assistant: ${assistantId}`);
  }

  // Check if Sophie already has a phone number assigned; if not, provision a dedicated free Vapi number
  const numbers = await vapiRequest<
    Array<{ id: string; number?: string; name?: string; assistantId?: string; provider?: string }>
  >(apiKey, 'GET', '/phone-number');

  let sophieNumber = numbers.find(
    (n) => n.assistantId === assistantId || n.name === 'Central Taxi - Sophie',
  );

  if (!sophieNumber) {
    const candidateAreaCodes = process.env.VAPI_AREA_CODE?.trim()
      ? [process.env.VAPI_AREA_CODE.trim()]
      : ['929', '231', '386', '415'];

    let createdNum: { id: string; number?: string; name?: string } | undefined;
    let lastError: unknown;
    for (const areaCode of candidateAreaCodes) {
      try {
        createdNum = await vapiRequest<{ id: string; number?: string; name?: string }>(
          apiKey,
          'POST',
          '/phone-number',
          {
            provider: 'vapi',
            name: 'Central Taxi - Sophie',
            numberDesiredAreaCode: areaCode,
            assistantId,
          },
        );
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!createdNum) {
      throw lastError instanceof Error ? lastError : new Error('Failed to provision Vapi number');
    }
    sophieNumber = createdNum;
    console.log(`Provisioned dedicated free Vapi phone number: ${createdNum.number ?? createdNum.id}`);
  } else if (sophieNumber.assistantId !== assistantId) {
    await vapiRequest(apiKey, 'PATCH', `/phone-number/${sophieNumber.id}`, {
      assistantId,
    });
    console.log(`Linked existing Sophie Vapi phone number: ${sophieNumber.number ?? sophieNumber.id}`);
  }

  console.log('\n=== Vapi Provisioning Summary (non-sensitive) ===');
  console.log(`VAPI_ASSISTANT_ID=${assistantId}`);
  console.log(`VAPI_CREDENTIAL_ID=${serverCredentialId ?? 'inline-headers'}`);
  console.log(`VAPI_PHONE_NUMBER_ID=${sophieNumber?.id ?? 'N/A'}`);
  console.log(`VAPI_PHONE_NUMBER=${sophieNumber?.number ?? 'N/A'}`);
  console.log(`VAPI_WEBHOOK_URL=${publicBaseUrl}/webhooks/vapi`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
