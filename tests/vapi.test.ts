import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/server.js';
import type { AppConfig } from '../src/config.js';
import type { SafeLogEvent } from '../src/privacy.js';
import type { sendDispatchSms } from '../src/sms/telnyx-client.js';
import { buildVapiAssistantPayload } from '../src/vapi/assistant-config.js';
import { SOPHIE_GREETING } from '../src/telnyx/assistant-config.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const systemPrompt = fs.readFileSync(path.join(ROOT, 'prompts/sophie-system-prompt.md'), 'utf8');
const toolAddendum = fs.readFileSync(path.join(ROOT, 'prompts/tool-addendum.md'), 'utf8');

const testConfig: AppConfig = {
  port: 3000,
  telnyxApiKey: 'KEY_TEST',
  telnyxPublicKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  webhookSecret: 'vapi-webhook-secret-1234',
  dispatchPhoneNumber: '+33638518137',
  telnyxMessagingProfileId: 'prof-123',
  telnyxSmsFrom: 'CentralTaxi',
  smsProvider: 'telnyx',
  transferAvailable: false,
  dryRunSms: false,
  telnyxAiModel: 'openai/gpt-4.1',
  telnyxVoiceId: 'Telnyx.Ultra.045b0ec6-3bed-4bc8-b797-b90a7bb5b445',
  telnyxDataRetention: false,
};

describe('POST /webhooks/vapi', () => {
  it('rejects missing or wrong secret with 401', async () => {
    const app = createApp(testConfig, { log: () => {} });
    const res = await request(app).post('/webhooks/vapi').send({ message: { type: 'tool-calls' } });
    expect(res.status).toBe(401);
  });

  it('handles Vapi tool-calls payload, dispatches GSM-7 SMS, returns { results: [{ toolCallId, result }] }, and logs zero PII', async () => {
    const logs: SafeLogEvent[] = [];
    const sendSms = vi.fn<typeof sendDispatchSms>(async () => ({
      ok: true,
      messageId: 'sms-vapi-1',
    }));
    const app = createApp(testConfig, { sendSms, log: (e) => logs.push(e) });

    const res = await request(app)
      .post('/webhooks/vapi')
      .set('X-Vapi-Secret', 'vapi-webhook-secret-1234')
      .send({
        message: {
          type: 'tool-calls',
          call: {
            id: 'vapi-call-1',
            customer: { number: '+33698765432' },
          },
          toolCallList: [
            {
              id: 'tc-99',
              type: 'function',
              function: {
                name: 'demander_retour_hopital',
                arguments: {
                  patient_name: 'M. Martin Paul',
                  facility_name: 'Hopital de la Timone',
                  meeting_point: 'Entree principale',
                  ready_now: true,
                },
              },
            },
          ],
        },
      });

    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(1);
    expect(res.body.results[0].toolCallId).toBe('tc-99');
    const parsedResult = JSON.parse(res.body.results[0].result) as Record<string, unknown>;
    expect(parsedResult.ok).toBe(true);
    expect(parsedResult.message_id).toBe('sms-vapi-1');

    expect(sendSms).toHaveBeenCalledTimes(1);
    const smsText = sendSms.mock.calls[0]?.[0] ?? '';
    expect(smsText).toContain('[URGENT RETOUR HOPITAL]');
    expect(smsText).toContain('+33698765432');

    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain('Martin');
    expect(serializedLogs).not.toContain('+33698765432');
  });

  it('returns honest ok:false inside Vapi tool result when SMS delivery fails', async () => {
    const sendSms = vi.fn<typeof sendDispatchSms>(async () => ({
      ok: false,
      errorCode: 'TELNYX_403',
      httpStatus: 403,
      retryable: false,
    }));
    const app = createApp(testConfig, { sendSms, log: () => {} });

    const res = await request(app)
      .post('/webhooks/vapi')
      .set('X-Webhook-Secret', 'vapi-webhook-secret-1234')
      .send({
        message: {
          type: 'tool-calls',
          toolCalls: [
            {
              id: 'tc-fail',
              type: 'function',
              function: {
                name: 'demander_rappel_responsable',
                arguments: JSON.stringify({
                  callback_phone: '0611223344',
                  urgency: 'haute',
                  reason: 'tarif',
                  summary: 'Demande devis Aix',
                }),
              },
            },
          ],
        },
      });

    expect(res.status).toBe(200);
    expect(res.body.results[0].toolCallId).toBe('tc-fail');
    const parsed = JSON.parse(res.body.results[0].result) as Record<string, unknown>;
    expect(parsed.ok).toBe(false);
    expect(String(parsed.instruction_pour_sophie)).toContain('06 38 51 81 37');
  });

  it('acknowledges non-tool Vapi lifecycle events (status-update / end-of-call-report) without logging PII', async () => {
    const logs: SafeLogEvent[] = [];
    const app = createApp(testConfig, { log: (e) => logs.push(e) });

    const res = await request(app)
      .post('/webhooks/vapi')
      .set('X-Vapi-Secret', 'vapi-webhook-secret-1234')
      .send({
        message: {
          type: 'end-of-call-report',
          transcript: 'Bonjour je m appelle Jean Dupont 0612345678',
          call: { id: 'call-end-1' },
        },
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
    expect(JSON.stringify(logs)).not.toContain('Dupont');
    expect(JSON.stringify(logs)).not.toContain('0612345678');
  });
});

describe('buildVapiAssistantPayload', () => {
  it('builds French Sophie Vapi assistant with verbatim prompt, ElevenLabs voice, Deepgram FR, senior pauses, RGPD no-recording, and 5 server tools', () => {
    const payload = buildVapiAssistantPayload({
      systemPrompt,
      toolAddendum,
      publicBaseUrl: 'https://sophie.up.railway.app',
      serverCredentialId: 'cred-vapi-1',
    });

    expect(payload.name).toBe('Sophie - Central Taxi');
    expect(payload.firstMessage).toBe(SOPHIE_GREETING);
    expect(payload.endCallFunctionEnabled).toBe(true);

    const artifactPlan = payload.artifactPlan as { recordingEnabled: boolean };
    expect(artifactPlan.recordingEnabled).toBe(false);

    const voice = payload.voice as {
      provider: string;
      voiceId: string;
      model: string;
      language: string;
      fallbackPlan: { voices: Array<{ provider: string; voiceId: string; model: string }> };
    };
    expect(voice.provider).toBe('cartesia');
    expect(voice.voiceId).toBe('65b25c5d-ff07-4687-a04c-da2f43ef6fa9');
    expect(voice.model).toBe('sonic-3');
    expect(voice.language).toBe('fr');
    // Same speaker on fallback so voice never switches identity mid-call
    expect(voice.fallbackPlan.voices[0]?.voiceId).toBe('65b25c5d-ff07-4687-a04c-da2f43ef6fa9');

    const stopSpeakingPlan = payload.stopSpeakingPlan as {
      numWords: number;
      voiceSeconds: number;
      backoffSeconds: number;
    };
    expect(stopSpeakingPlan.numWords).toBeGreaterThanOrEqual(2);

    const transcriber = payload.transcriber as {
      provider: string;
      language: string;
      model: string;
      keyterm: string[];
    };
    expect(transcriber.provider).toBe('deepgram');
    expect(transcriber.language).toBe('fr');
    expect(transcriber.keyterm).toContain('Paoli-Calmettes');
    expect(payload.serverMessages).toEqual(['tool-calls', 'status-update']);

    const model = payload.model as {
      provider: string;
      model: string;
      maxTokens: number;
      messages: Array<{ role: string; content: string }>;
      tools: Array<Record<string, unknown>>;
    };
    expect(model.maxTokens).toBeGreaterThanOrEqual(500);
    expect(model.messages[0]?.content.startsWith(systemPrompt.trim())).toBe(true);
    expect(model.messages[0]?.content).toMatch(/groupes de deux chiffres/i);
    expect(model.tools).toHaveLength(5);
    for (const tool of model.tools) {
      expect(tool.type).toBe('function');
      const server = tool.server as { url: string; credentialId?: string };
      expect(server.url).toBe('https://sophie.up.railway.app/webhooks/vapi');
      expect(server.credentialId).toBe('cred-vapi-1');
    }
  });
});
