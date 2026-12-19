import { describe, it, expect } from 'vitest';
import { REDACTION_TOKEN, redactSensitiveText, logSafeEvent, type SafeLogEvent } from '../src/privacy.js';

describe('redactSensitiveText', () => {
  it('redacts spaced and compact 13/15-digit French NIR numbers including Corsica 2A/2B', () => {
    const r1 = redactSensitiveText('Mon numero secu est 1 85 05 13 055 123 45 merci');
    expect(r1.text).toBe(`Mon numero secu est ${REDACTION_TOKEN} merci`);
    expect(r1.redactedCount).toBe(1);

    const r2 = redactSensitiveText('NIR: 2850513055123');
    expect(r2.text).toBe(`NIR: ${REDACTION_TOKEN}`);
    expect(r2.redactedCount).toBe(1);

    const r3 = redactSensitiveText('Secu 2 54 12 2A 004 123 88');
    expect(r3.text).toBe(`Secu ${REDACTION_TOKEN}`);
    expect(r3.redactedCount).toBe(1);
  });

  it('redacts French IBAN and valid Luhn 16-digit payment card numbers', () => {
    const iban = redactSensitiveText('IBAN FR76 3000 6000 0112 3456 7890 189 svp');
    expect(iban.text).toBe(`IBAN ${REDACTION_TOKEN} svp`);
    expect(iban.redactedCount).toBe(1);

    const card = redactSensitiveText('Carte 4532 1488 0343 6464');
    expect(card.text).toBe(`Carte ${REDACTION_TOKEN}`);
    expect(card.redactedCount).toBe(1);

    const nonLuhn = redactSensitiveText('Ref 4532 1488 0343 6467');
    expect(nonLuhn.text).toBe('Ref 4532 1488 0343 6467');
    expect(nonLuhn.redactedCount).toBe(0);
  });

  it('never falsely redacts French phone numbers or Marseille postal codes and addresses', () => {
    const text = 'Appeler 06 38 51 81 37 ou +33 6 12 34 56 78 ou 0491001122 - 68 Avenue de Saint-Menet, 13011 Marseille';
    const res = redactSensitiveText(text);
    expect(res.text).toBe(text);
    expect(res.redactedCount).toBe(0);
  });
});

describe('logSafeEvent', () => {
  it('outputs JSON with only allowlisted non-PII metadata keys', () => {
    const lines: string[] = [];
    const unsafeInput = {
      requestId: 'req-1',
      event: 'tool_dispatch',
      tool: 'enregistrer_reservation',
      status: 'ok',
      channel: 'sms',
      telnyxMessageId: 'msg-123',
      durationMs: 142,
      redactedCount: 0,
      patient_name: 'Mme Dupont Marie',
      callback_phone: '0612345678',
      sms_body: 'SECRET BODY',
    } as unknown as SafeLogEvent;

    logSafeEvent(unsafeInput, (line) => lines.push(line));
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.requestId).toBe('req-1');
    expect(parsed.tool).toBe('enregistrer_reservation');
    expect(parsed.telnyxMessageId).toBe('msg-123');
    expect(parsed).not.toHaveProperty('patient_name');
    expect(parsed).not.toHaveProperty('callback_phone');
    expect(parsed).not.toHaveProperty('sms_body');
  });
});
