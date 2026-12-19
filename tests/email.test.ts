import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { sendDispatchEmail } from '../src/email/brevo-client.js';
import { formatDispatchEmail } from '../src/email/formatter.js';
import { REDACTION_TOKEN, type SafeLogEvent } from '../src/privacy.js';
import type { ValidatedToolPayload } from '../src/tools/schemas.js';

const env = {
  TELNYX_API_KEY: 'test', TELNYX_PUBLIC_KEY: 'test', TELNYX_MESSAGING_PROFILE_ID: 'test',
  WEBHOOK_SECRET: 'test-only-fake-secret', DISPATCH_CHANNEL: 'email',
  EMAIL_FROM: 'sophie@example.org', BREVO_API_KEY: 'fake-key',
};
const config = loadConfig(env);
const now = new Date('2027-01-08T23:15:00Z');
const contact = { patient_name: 'Élodie Exemple', callback_phone: '06 39 98 00 42' };
const reservation: ValidatedToolPayload = {
  tool: 'enregistrer_reservation',
  payload: {
    ...contact, transport_date: '2027-01-10', appointment_time: '10h30',
    pickup_address: '1 rue du Test, Marseille', destination_facility: 'La Timone',
    needs_return: 'a_confirmer', has_prescription: 'en_cours', trip_frequency: 'regulier',
    recurring_schedule: 'Lundi et vendredi', assistance_needs: 'Aide '.repeat(42) + 'fauteuil pliant',
  },
};
const cases: [ValidatedToolPayload, string, string][] = [
  [reservation, 'réservation', 'fauteuil pliant'],
  [{ tool: 'demander_retour_hopital', payload: {
    ...contact, facility_name: 'La Timone', meeting_point: 'Entrée nord', ready_now: true,
  } }, 'Urgent', 'Entrée nord'],
  [{ tool: 'signaler_retard_chauffeur', payload: {
    ...contact, pickup_address: 'Marseille', scheduled_time: '9h', appointment_at_risk: true,
  } }, 'Urgent', 'Rendez-vous compromis — Oui'],
  [{ tool: 'modifier_ou_annuler_transport', payload: {
    ...contact, action: 'modification', original_trip_details: 'Vendredi à 10h', requested_change: 'Vendredi à 11h',
  } }, 'Modification', 'Vendredi à 11h'],
  [{ tool: 'modifier_ou_annuler_transport', payload: {
    ...contact, action: 'annulation', original_trip_details: 'Samedi à 10h',
  } }, 'Annulation', 'Samedi à 10h'],
  [{ tool: 'demander_rappel_responsable', payload: {
    ...contact, urgency: 'haute', reason: 'transfert_indisponible', summary: 'Rappel dès que possible',
  } }, 'Urgent', 'Rappel dès que possible'],
];

describe('Sophie email dispatch', () => {
  it('requires an authenticated sender configuration in email mode', () => {
    expect(() => loadConfig({ ...env, EMAIL_FROM: '' })).toThrow(/EMAIL_FROM/);
    expect(() => loadConfig({ ...env, BREVO_API_KEY: '' })).toThrow(/BREVO_API_KEY/);
    expect(() => loadConfig({ ...env, EMAIL_FROM: 'not-an-address' })).toThrow();
    expect(() => loadConfig({ ...env, DISPATCH_CHANNEL: 'both' })).toThrow();
  });

  it.each(cases)('formats the full request for $tool without patient data in the subject', (data, title, detail) => {
    const mail = formatDispatchEmail(data, undefined, now);
    expect(mail.subject).toContain(title);
    expect(mail.subject).not.toContain(contact.patient_name);
    expect(mail.subject).not.toContain(contact.callback_phone);
    expect(mail.textContent).toContain(contact.patient_name);
    expect(mail.textContent).toContain(contact.callback_phone);
    expect(mail.textContent).toContain('09/01/2027');
    expect(mail.textContent).toContain(detail);
  });

  it('masks sensitive fields and prevents inserting a new field through the caller name', () => {
    const mail = formatDispatchEmail({
      tool: 'demander_rappel_responsable', payload: {
        ...contact, patient_name: 'Exemple\r\nCopie à autre', summary: 'Carte 4111 1111 1111 1111',
        urgency: 'normale', reason: 'autre',
      },
    }, undefined, now);
    expect(mail.textContent).toContain(REDACTION_TOKEN);
    expect(mail.textContent).not.toContain('4111');
    expect(mail.textContent).not.toContain('\nCopie');
  });

  it('routes one Vapi reservation to the fixed mailbox, with no SMS or personal data in logs', async () => {
    const logs: SafeLogEvent[] = [];
    const sendSms = vi.fn();
    const transport = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ messageId: '<brevo-id@example.org>' }, { status: 201 }),
    );
    const app = createApp(config, {
      now: () => now, sendSms, log: event => logs.push(event),
      sendEmail: (mail, cfg) => sendDispatchEmail(mail, cfg, transport),
    });
    const tool = { id: 'tc-mail', function: { name: reservation.tool, arguments: {
      ...reservation.payload, confirmation_trajet: 'trajet_confirme',
      to: 'fake@example.org', cc: 'other@example.org', headers: { 'X-Sib-Sandbox': 'drop' },
    } } };
    const res = await request(app).post('/webhooks/vapi').set('X-Vapi-Secret', env.WEBHOOK_SECRET)
      .send({ message: { type: 'tool-calls', toolCallList: [tool, tool], artifact: { messages: [
        { role: 'bot', message: 'Dimanche à la Timone, c’est bien cela ?' },
        { role: 'user', message: 'Oui.' },
      ] } } });
    expect(JSON.parse(res.body.results[0].result)).toMatchObject({ ok: true, channel: 'email' });
    expect(sendSms).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledOnce();
    const [url, options] = transport.mock.calls[0]!;
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    const body = JSON.parse(String(options?.body));
    expect(body.sender.email).toBe(env.EMAIL_FROM);
    expect(body.to).toEqual([{ email: 'contact@central-taxi.fr' }]);
    expect(body).not.toHaveProperty('cc');
    expect(body).not.toHaveProperty('headers');
    expect(body.textContent.length).toBeGreaterThan(450);
    expect(body.textContent).toContain('fauteuil pliant');
    expect(logs[0]).toMatchObject({ event: 'tool_email_sent', channel: 'email' });
    expect(JSON.stringify([logs, res.body])).not.toMatch(/Élodie|06 39|brevo-id|fake-key/);
    const health = await request(app).get('/health');
    expect(health.body).toMatchObject({ dispatch_channel: 'email', dry_run_email: false });
  });

  it.each([401, 429, 500, 201])('does not confirm or fall back to SMS without a Brevo receipt (%s)', async status => {
    const sendSms = vi.fn();
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ message: 'secret' }, { status }));
    const app = createApp(config, {
      sendSms, log: () => {}, sendEmail: (mail, cfg) => sendDispatchEmail(mail, cfg, transport),
    });
    const res = await request(app).post('/webhooks/tools/enregistrer_reservation')
      .set('X-Webhook-Secret', env.WEBHOOK_SECRET).send(reservation.payload);
    expect(res.body).toMatchObject({ ok: false, error_code: 'EMAIL_DELIVERY_FAILED' });
    expect(transport).toHaveBeenCalledOnce();
    expect(sendSms).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  it('does not retry after an uncertain timeout', async () => {
    const transport = vi.fn<typeof fetch>().mockRejectedValue(new DOMException('timeout', 'TimeoutError'));
    const result = await sendDispatchEmail(formatDispatchEmail(reservation, undefined, now), config, transport);
    expect(result).toMatchObject({ ok: false, errorCode: 'EMAIL_TIMEOUT_OR_NETWORK' });
    expect(transport).toHaveBeenCalledOnce();
  });

  it('does not send or confirm in dry run mode, even with no Brevo credentials', async () => {
    const transport = vi.fn<typeof fetch>();
    const cfg = loadConfig({ ...env, BREVO_API_KEY: '', EMAIL_FROM: '', DRY_RUN_EMAIL: 'true' });
    const result = await sendDispatchEmail(formatDispatchEmail(reservation, undefined, now), cfg, transport);
    expect(result).toMatchObject({ ok: false, errorCode: 'EMAIL_DRY_RUN' });
    expect(transport).not.toHaveBeenCalled();
  });

  it('keeps the previous SMS channel when the new setting is absent', () => {
    expect(loadConfig({ ...env, DISPATCH_CHANNEL: undefined }).dispatchChannel).toBe('sms');
  });
});
