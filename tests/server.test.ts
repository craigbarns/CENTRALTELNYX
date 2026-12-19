import { describe, it, expect, vi } from 'vitest';
import crypto from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/server.js';
import type { AppConfig } from '../src/config.js';
import type { SafeLogEvent } from '../src/privacy.js';
import type { sendDispatchSms } from '../src/sms/telnyx-client.js';

function createTestKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPublicKeyBase64 = spki.subarray(spki.length - 32).toString('base64');
  return { rawPublicKeyBase64, privateKey };
}

function sign(privateKey: crypto.KeyObject, ts: string, rawBody: string): string {
  return crypto.sign(null, Buffer.from(`${ts}|${rawBody}`, 'utf8'), privateKey).toString('base64');
}

function makeConfig(publicKeyBase64: string): AppConfig {
  return {
    port: 3000,
    telnyxApiKey: 'KEY_TEST',
    telnyxPublicKey: publicKeyBase64,
    webhookSecret: 'webhook-secret-test-1234',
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
}

describe('Express webhook server', () => {
  it('GET /health returns 200 ok with transfer_available false', async () => {
    const { rawPublicKeyBase64 } = createTestKeypair();
    const app = createApp(makeConfig(rawPublicKeyBase64));

    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      service: 'central-taxi-telnyx',
      transfer_available: false,
    });
  });

  it('POST /webhooks/telnyx/init rejects missing/invalid Ed25519 signature with 401', async () => {
    const { rawPublicKeyBase64 } = createTestKeypair();
    const app = createApp(makeConfig(rawPublicKeyBase64));

    const res = await request(app)
      .post('/webhooks/telnyx/init')
      .set('Content-Type', 'application/json')
      .send('{"data":{"payload":{"from":"+33612345678"}}}');
    expect(res.status).toBe(401);
  });

  it('POST /webhooks/telnyx/init accepts valid Ed25519 over non-canonical JSON and returns Europe/Paris time', async () => {
    const { rawPublicKeyBase64, privateKey } = createTestKeypair();
    // 2026-12-19 23:30 UTC == 2026-12-20 00:30 Europe/Paris (dimanche 20 decembre 2026)
    const fixedNow = new Date('2026-12-19T23:30:00.000Z');
    const app = createApp(makeConfig(rawPublicKeyBase64), { now: () => fixedNow });

    const rawBody = '{  "data": {  "payload": { "telnyx_end_user_target": "+33612345678" } } }';
    const ts = String(Math.floor(fixedNow.getTime() / 1000));
    const signature = sign(privateKey, ts, rawBody);

    const res = await request(app)
      .post('/webhooks/telnyx/init')
      .set('Content-Type', 'application/json')
      .set('telnyx-timestamp', ts)
      .set('telnyx-signature-ed25519', signature)
      .send(rawBody);

    expect(res.status).toBe(200);
    expect(res.body.dynamic_variables.current_date_iso_paris).toBe('2026-12-20');
    expect(res.body.dynamic_variables.current_day_paris.toLowerCase()).toBe('dimanche');
    expect(res.body.dynamic_variables.current_datetime_paris).toMatch(/20.*2026.*00[:h]30/i);
    expect(res.body.dynamic_variables.caller_phone).toBe('+33612345678');
    expect(res.body.dynamic_variables.transfer_available).toBe('non');
  });

  it('POST /webhooks/tools/enregistrer_reservation rejects missing X-Webhook-Secret with 401', async () => {
    const { rawPublicKeyBase64 } = createTestKeypair();
    const app = createApp(makeConfig(rawPublicKeyBase64));

    const res = await request(app)
      .post('/webhooks/tools/enregistrer_reservation')
      .send({});
    expect(res.status).toBe(401);
  });

  it('dispatches SMS on valid reservation tool call and logs zero patient PII', async () => {
    const { rawPublicKeyBase64 } = createTestKeypair();
    const logs: SafeLogEvent[] = [];
    const sendSms = vi.fn<typeof sendDispatchSms>(async () => ({
      ok: true,
      messageId: 'telnyx-msg-42',
    }));
    const app = createApp(makeConfig(rawPublicKeyBase64), {
      sendSms,
      log: (entry) => logs.push(entry),
    });

    const res = await request(app)
      .post('/webhooks/tools/enregistrer_reservation')
      .set('X-Webhook-Secret', 'webhook-secret-test-1234')
      .send({
        patient_name: 'Mme Dupont Marie',
        callback_phone: '06 12 34 56 78',
        transport_date: '22/12/2026',
        appointment_time: '10h30',
        pickup_address: '12 rue de la Republique, 13002 Marseille',
        destination_facility: 'Institut Paoli-Calmettes',
        needs_return: 'oui',
        has_prescription: 'oui',
        trip_frequency: 'ponctuel',
      });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      channel: 'sms',
      message_id: 'telnyx-msg-42',
    });
    expect(res.body.instruction_pour_sophie).toMatch(/transmise/i);
    expect(sendSms).toHaveBeenCalledTimes(1);
    const sentSmsText = sendSms.mock.calls[0]?.[0] ?? '';
    expect(sentSmsText).toContain('[NOUVELLE RESA]');
    expect(sentSmsText).toContain('Mme Dupont Marie');

    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain('Dupont');
    expect(serializedLogs).not.toContain('06 12 34 56 78');
    expect(serializedLogs).not.toContain('Republique');
    expect(serializedLogs).toContain('telnyx-msg-42');
  });

  it('handles hospital return without callback_phone gracefully and accepts nested arguments wrapper', async () => {
    const { rawPublicKeyBase64 } = createTestKeypair();
    const sendSms = vi.fn<typeof sendDispatchSms>(async () => ({
      ok: true,
      messageId: 'telnyx-msg-retour',
    }));
    const app = createApp(makeConfig(rawPublicKeyBase64), { sendSms, log: () => {} });

    const res = await request(app)
      .post('/webhooks/tools/demander_retour_hopital')
      .set('X-Webhook-Secret', 'webhook-secret-test-1234')
      .send({
        arguments: {
          patient_name: 'M. Martin Paul',
          facility_name: 'Hopital de la Timone',
          meeting_point: 'Entree principale',
          ready_now: 'oui',
        },
        telnyx_end_user_target: '+33698765432',
      });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(sendSms.mock.calls[0]?.[0]).toContain('+33698765432');
    expect(sendSms.mock.calls[0]?.[0]).toContain('[URGENT RETOUR HOPITAL]');
  });

  it('returns HTTP 200 ok:false INVALID_PAYLOAD without calling sendSms when required field is blank', async () => {
    const { rawPublicKeyBase64 } = createTestKeypair();
    const sendSms = vi.fn<typeof sendDispatchSms>();
    const app = createApp(makeConfig(rawPublicKeyBase64), { sendSms, log: () => {} });

    const res = await request(app)
      .post('/webhooks/tools/enregistrer_reservation')
      .set('X-Webhook-Secret', 'webhook-secret-test-1234')
      .send({
        patient_name: '   ',
        callback_phone: '0612345678',
      });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.error_code).toBe('INVALID_PAYLOAD');
    expect(sendSms).not.toHaveBeenCalled();
  });

  it('returns HTTP 200 ok:false SMS_DELIVERY_FAILED when Telnyx SMS fails so Sophie never lies', async () => {
    const { rawPublicKeyBase64 } = createTestKeypair();
    const sendSms = vi.fn<typeof sendDispatchSms>(async () => ({
      ok: false,
      errorCode: 'TELNYX_403',
      httpStatus: 403,
      retryable: false,
    }));
    const app = createApp(makeConfig(rawPublicKeyBase64), { sendSms, log: () => {} });

    const res = await request(app)
      .post('/webhooks/tools/signaler_retard_chauffeur')
      .set('X-Webhook-Secret', 'webhook-secret-test-1234')
      .send({
        patient_name: 'Mme Moreau Anne',
        pickup_address: '45 bd Michelet, 13008 Marseille',
        scheduled_time: '09h00',
        appointment_at_risk: true,
      });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.error_code).toBe('SMS_DELIVERY_FAILED');
    expect(res.body.instruction_pour_sophie).toContain('06 38 51 81 37');
    expect(res.body.instruction_pour_sophie).toContain('contact@central-taxi.fr');
  });

  it('returns 404 for unknown tool name', async () => {
    const { rawPublicKeyBase64 } = createTestKeypair();
    const app = createApp(makeConfig(rawPublicKeyBase64));

    const res = await request(app)
      .post('/webhooks/tools/unknown_tool')
      .set('X-Webhook-Secret', 'webhook-secret-test-1234')
      .send({});
    expect(res.status).toBe(404);
  });

  it('POST /webhooks/telnyx/events requires Ed25519 and logs only non-PII metadata', async () => {
    const { rawPublicKeyBase64, privateKey } = createTestKeypair();
    const fixedNow = new Date('2026-12-19T10:00:00.000Z');
    const logs: SafeLogEvent[] = [];
    const app = createApp(makeConfig(rawPublicKeyBase64), {
      now: () => fixedNow,
      log: (entry) => logs.push(entry),
    });

    const unauth = await request(app).post('/webhooks/telnyx/events').send({ data: { event_type: 'call.hangup' } });
    expect(unauth.status).toBe(401);

    const rawBody = JSON.stringify({
      data: {
        id: 'evt-99',
        event_type: 'call.hangup',
        payload: {
          call_control_id: 'v3:abc123',
          from: '+33699999999',
          caller_name: 'Secret Patient',
        },
      },
    });
    const ts = String(Math.floor(fixedNow.getTime() / 1000));
    const sig = sign(privateKey, ts, rawBody);

    const ok = await request(app)
      .post('/webhooks/telnyx/events')
      .set('Content-Type', 'application/json')
      .set('telnyx-timestamp', ts)
      .set('telnyx-signature-ed25519', sig)
      .send(rawBody);

    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ received: true });
    const serialized = JSON.stringify(logs);
    expect(serialized).toContain('call.hangup');
    expect(serialized).not.toContain('Secret Patient');
    expect(serialized).not.toContain('+33699999999');
  });
});
