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
const toolAddendum = fs.readFileSync(path.join(ROOT, 'prompts/vapi-addendum.md'), 'utf8');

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
  const reservation = {
    patient_name: 'Patient Test',
    confirmation_trajet: 'trajet_confirme',
    callback_phone: '06 39 98 00 42',
    transport_date: '2027-01-08',
    appointment_time: '10h30',
    pickup_address: '1 rue de Test, Marseille',
    destination_facility: 'La Timone',
    needs_return: 'oui',
    has_prescription: 'en_cours',
    trip_frequency: 'ponctuel',
  };
  const invocation = {
    id: 'tc-resa',
    function: { name: 'enregistrer_reservation', arguments: reservation },
  };
  const confirmedMessages = [
    { role: 'bot', message: 'Vendredi à dix heures trente à la Timone, c’est bien cela ?' },
    { role: 'user', message: 'Oui, exactement.' },
  ];

  it('offers a callback if no exchange is available, even when the model claims approval', async () => {
    const sendSms = vi.fn<typeof sendDispatchSms>();
    const app = createApp(testConfig, { sendSms, log: () => {} });
    const res = await request(app).post('/webhooks/vapi')
      .set('X-Vapi-Secret', testConfig.webhookSecret)
      .send({ message: {
        type: 'tool-calls', artifact: { messages: [{ role: 'system', message: 'Test' }] },
        toolCallList: [invocation],
      } });
    expect(JSON.parse(res.body.results[0].result)).toMatchObject({
      ok: false, error_code: 'CONFIRMATION_UNAVAILABLE',
    });
    expect(sendSms).not.toHaveBeenCalled();
  });

  it.each([
    ['telephone_seul', 'Il se termine bien par quarante-deux ?', 'Oui'],
    ['trajet_confirme', 'Il se termine bien par quarante-deux ?', 'Oui. Je pars vendredi à dix heures.'],
    ['trajet_confirme', 'La Timone à dix heures, c’est bien cela ?', 'Non, onze heures.'],
    ['trajet_confirme', 'La Timone à dix heures, c’est bien cela ?', 'Attendez.'],
    [undefined, 'La Timone à dix heures, c’est bien cela ?', 'Oui.'],
  ])('does not send for %s after “%s” and “%s”', async (confirmation, question, answer) => {
    const sendSms = vi.fn<typeof sendDispatchSms>();
    const app = createApp(testConfig, { sendSms, log: () => {} });
    const res = await request(app).post('/webhooks/vapi')
      .set('X-Vapi-Secret', testConfig.webhookSecret)
      .send({ message: {
        type: 'tool-calls',
        artifact: { messages: [{ role: 'bot', message: question }, { role: 'user', message: answer }] },
        toolCallList: [{
          id: 'tc-wait',
          function: { ...invocation.function, arguments: { ...reservation, confirmation_trajet: confirmation } },
        }],
      } });
    expect(JSON.parse(res.body.results[0].result)).toMatchObject({
      ok: false, error_code: 'CONFIRMATION_REQUIRED',
    });
    expect(sendSms).not.toHaveBeenCalled();
  });

  it('sends after the caller confirms the corrected time in a separate turn', async () => {
    const sendSms = vi.fn<typeof sendDispatchSms>(async () => ({ ok: true, messageId: 'approved' }));
    const app = createApp(testConfig, { sendSms, log: () => {} });
    const res = await request(app).post('/webhooks/vapi')
      .set('X-Vapi-Secret', testConfig.webhookSecret)
      .send({ message: {
        type: 'tool-calls',
        artifact: { messagesOpenAIFormatted: [
          { role: 'assistant', content: 'Il se termine bien par quarante-deux ?' },
          { role: 'user', content: 'Oui.' },
          { role: 'assistant', content: 'Le rendez-vous est à dix heures trente, c’est bien ça ?' },
          { role: 'user', content: 'Oui, exactement.' },
          { role: 'assistant', content: null, tool_calls: [invocation] },
        ] },
        toolCallList: [invocation],
      } });
    expect(JSON.parse(res.body.results[0].result).ok).toBe(true);
    expect(sendSms).toHaveBeenCalledTimes(1);
  });

  it('handles a long call and dispatches once for repeated representations of one tool invocation', async () => {
    const sendSms = vi.fn<typeof sendDispatchSms>(async () => ({ ok: true, messageId: 'unique' }));
    const app = createApp(testConfig, { sendSms, log: () => {} });
    const res = await request(app).post('/webhooks/vapi')
      .set('X-Vapi-Secret', testConfig.webhookSecret)
      .send({ message: {
        type: 'tool-calls', artifact: { messages: confirmedMessages, transcript: 'x'.repeat(90 * 1024) },
        toolCallList: [invocation, invocation],
        toolWithToolCallList: [{ toolCall: invocation }],
      } });
    expect(res.status).toBe(200);
    expect(res.body.results).toHaveLength(1);
    expect(JSON.parse(res.body.results[0].result).ok).toBe(true);
    expect(sendSms).toHaveBeenCalledTimes(1);
    expect(sendSms.mock.calls[0]?.[0]).toContain(reservation.callback_phone);
  });

  it('reads the nested tool call when the primary list is empty', async () => {
    const sendSms = vi.fn<typeof sendDispatchSms>(async () => ({ ok: true, messageId: 'nested' }));
    const app = createApp(testConfig, { sendSms, log: () => {} });
    const res = await request(app).post('/webhooks/vapi')
      .set('X-Vapi-Secret', testConfig.webhookSecret)
      .send({ message: {
        type: 'tool-calls', messages: confirmedMessages, toolCallList: [], toolWithToolCallList: [{ toolCall: invocation }],
      } });
    expect(res.body.results[0].toolCallId).toBe(invocation.id);
    expect(sendSms).toHaveBeenCalledTimes(1);
  });

  it('never sends an untraceable invocation without a tool call ID', async () => {
    const sendSms = vi.fn<typeof sendDispatchSms>();
    const app = createApp(testConfig, { sendSms, log: () => {} });
    const res = await request(app).post('/webhooks/vapi')
      .set('X-Vapi-Secret', testConfig.webhookSecret)
      .send({ message: { type: 'tool-calls', toolCalls: [{ function: invocation.function }] } });
    expect(res.status).toBe(400);
    expect(sendSms).not.toHaveBeenCalled();
  });

  it.each(['06 39 98', '+33 6 39 98 00', '{{customer.number}}', 'inconnu'])(
    'asks for correction of %s without sending or silently substituting caller ID',
    async (phone) => {
      const sendSms = vi.fn<typeof sendDispatchSms>();
      const app = createApp(testConfig, { sendSms, log: () => {} });
      const res = await request(app).post('/webhooks/vapi')
        .set('X-Vapi-Secret', testConfig.webhookSecret)
        .send({ message: {
          type: 'tool-calls', messages: confirmedMessages, call: { customer: { number: '+33639980042' } },
          toolCallList: [{
            id: 'tc-bad-number',
            function: { ...invocation.function, arguments: { ...reservation, callback_phone: phone } },
          }],
        } });
      const result = JSON.parse(res.body.results[0].result);
      expect(result).toMatchObject({ ok: false, error_code: 'INVALID_PAYLOAD' });
      expect(result.missing_or_invalid).toEqual([expect.stringContaining('callback_phone')]);
      expect(sendSms).not.toHaveBeenCalled();
    },
  );

  it('does not tell the caller a simulated SMS was transmitted', async () => {
    const app = createApp({ ...testConfig, dryRunSms: true }, { log: () => {} });
    const res = await request(app).post('/webhooks/vapi')
      .set('X-Vapi-Secret', testConfig.webhookSecret)
      .send({ message: { type: 'tool-calls', messages: confirmedMessages, toolCallList: [invocation] } });
    expect(JSON.parse(res.body.results[0].result)).toMatchObject({
      ok: false, error_code: 'SMS_DRY_RUN',
    });
  });

  it('rejects payloads above 512 KiB without a 500 or an SMS', async () => {
    const sendSms = vi.fn<typeof sendDispatchSms>();
    const app = createApp(testConfig, { sendSms, log: () => {} });
    const res = await request(app).post('/webhooks/vapi')
      .set('X-Vapi-Secret', testConfig.webhookSecret)
      .send({ message: {
        type: 'tool-calls', toolCallList: [invocation], padding: 'x'.repeat(512 * 1024),
      } });
    expect(res.status).toBe(413);
    expect(res.body.error_code).toBe('PAYLOAD_TOO_LARGE');
    expect(sendSms).not.toHaveBeenCalled();
  });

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
  it('builds Sophie with the original prompt, French Cartesia and Deepgram, recording off and 5 server tools', () => {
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
      interruptionPhrases: string[];
      backoffSeconds: number;
    };
    expect(stopSpeakingPlan.numWords).toBeGreaterThanOrEqual(2);
    expect(stopSpeakingPlan.interruptionPhrases).toContain('attendez');

    const transcriber = payload.transcriber as {
      provider: string;
      language: string;
      model: string;
      keyterm: string[];
    };
    expect(transcriber.provider).toBe('deepgram');
    expect(transcriber.language).toBe('fr');
    expect(transcriber.keyterm).toContain('Paoli-Calmettes');
    expect(transcriber).toMatchObject({ smartFormat: false, numerals: true });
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
    const instructions = model.messages[0]!.content;
    expect(instructions).toContain('{{customer.number}}');
    expect(instructions).toContain('Europe/Paris');
    expect(instructions).toContain('sans relire le téléphone');
    expect(instructions).toContain('deux derniers chiffres en toutes lettres');
    expect(instructions).toContain('INVALID_PAYLOAD');
    expect(instructions).toContain('CONFIRMATION_UNAVAILABLE');
    expect(instructions).toContain('`endCall`');
    expect(instructions).not.toMatch(/hangup|caller_phone|transfer_available|current_datetime_paris/);
    expect(model.tools).toHaveLength(5);
    expect(model.tools[0]).toMatchObject({
      function: {
        name: 'enregistrer_reservation',
        parameters: { required: expect.arrayContaining(['confirmation_trajet']) },
      },
    });
    for (const tool of model.tools) {
      expect(tool.type).toBe('function');
      expect(tool.messages).toEqual([{ type: 'request-start', content: "Un instant, s'il vous plaît." }]);
      const server = tool.server as { url: string; credentialId?: string };
      expect(server.url).toBe('https://sophie.up.railway.app/webhooks/vapi');
      expect(server.credentialId).toBe('cred-vapi-1');
    }
  });

  it('leaves time for number dictation and checks in once before a silence timeout', () => {
    const payload = buildVapiAssistantPayload({
      systemPrompt, toolAddendum, publicBaseUrl: 'https://example.test',
    });
    const plan = payload.startSpeakingPlan as {
      transcriptionEndpointingPlan: { onNumberSeconds: number; onPunctuationSeconds: number };
    };
    expect(plan.transcriptionEndpointingPlan.onNumberSeconds).toBeGreaterThanOrEqual(1.5);
    expect(plan.transcriptionEndpointingPlan.onPunctuationSeconds).toBeLessThan(0.6);
    expect(payload.hooks).toMatchObject([{
      on: 'customer.speech.timeout',
      options: { timeoutSeconds: 12, triggerMaxCount: 1, triggerResetMode: 'onUserSpeech' },
      do: [{ type: 'say', exact: [expect.stringContaining('Prenez votre temps')] }],
    }]);
    expect(payload.silenceTimeoutSeconds).toBeGreaterThan(30);
  });
});
