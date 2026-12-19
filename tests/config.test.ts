import { describe, it, expect } from 'vitest';
import { loadConfig, normalizeE164 } from '../src/config.js';

const baseEnv = {
  PORT: '3000',
  TELNYX_API_KEY: 'KEY_TEST',
  TELNYX_PUBLIC_KEY: 'BASE64_PUBKEY',
  WEBHOOK_SECRET: 'super-secret-token-1234',
  DISPATCH_PHONE_NUMBER: '+33638518137',
  TELNYX_MESSAGING_PROFILE_ID: 'prof-123',
  TELNYX_SMS_FROM: 'CentralTaxi',
};

describe('loadConfig', () => {
  it('loads valid defaults with transfer disabled when no transfer number is set', () => {
    const cfg = loadConfig(baseEnv);
    expect(cfg.dispatchPhoneNumber).toBe('+33638518137');
    expect(cfg.telnyxSmsFrom).toBe('CentralTaxi');
    expect(cfg.transferAvailable).toBe(false);
    expect(cfg.telnyxDataRetention).toBe(false);
    expect(cfg.dryRunSms).toBe(false);
    expect(cfg.telnyxAiModel).toBe('openai/gpt-4.1');
    expect(cfg.telnyxVoiceId).toBe('Telnyx.Ultra.045b0ec6-3bed-4bc8-b797-b90a7bb5b445');
  });

  it('rejects TRANSFER_PHONE_NUMBER identical to DISPATCH_PHONE_NUMBER (anti-loop)', () => {
    expect(() =>
      loadConfig({
        ...baseEnv,
        TRANSFER_PHONE_NUMBER: '06 38 51 81 37',
        TELNYX_FROM_NUMBER: '+33974000001',
      }),
    ).toThrow(/loop|boucle|identique|distinct/i);
  });

  it('enables transfer only when distinct TRANSFER_PHONE_NUMBER and TELNYX_FROM_NUMBER are both set', () => {
    const cfg = loadConfig({
      ...baseEnv,
      TRANSFER_PHONE_NUMBER: '+33600000002',
      TELNYX_FROM_NUMBER: '+33974000001',
    });
    expect(cfg.transferAvailable).toBe(true);
    expect(cfg.transferPhoneNumber).toBe('+33600000002');
    expect(cfg.telnyxFromNumber).toBe('+33974000001');
  });

  it('keeps transfer disabled when only one of TRANSFER_PHONE_NUMBER or TELNYX_FROM_NUMBER is set', () => {
    const cfg = loadConfig({
      ...baseEnv,
      TRANSFER_PHONE_NUMBER: '+33600000002',
    });
    expect(cfg.transferAvailable).toBe(false);
  });

  it('rejects alphanumeric sender longer than 11 chars or containing accents/spaces', () => {
    expect(() => loadConfig({ ...baseEnv, TELNYX_SMS_FROM: 'Central Taxi' })).toThrow();
    expect(() => loadConfig({ ...baseEnv, TELNYX_SMS_FROM: 'CentralTaxi13' })).toThrow();
    expect(() => loadConfig({ ...baseEnv, TELNYX_SMS_FROM: 'Céntral' })).toThrow();
  });

  it('accepts valid E.164 phone number as TELNYX_SMS_FROM', () => {
    const cfg = loadConfig({ ...baseEnv, TELNYX_SMS_FROM: '+14155550199' });
    expect(cfg.telnyxSmsFrom).toBe('+14155550199');
  });

  it('normalizes French local 06 numbers to E.164', () => {
    expect(normalizeE164('06 38 51 81 37')).toBe('+33638518137');
    expect(normalizeE164('+33 6 38 51 81 37')).toBe('+33638518137');
    expect(normalizeE164('0033 6.38.51.81.37')).toBe('+33638518137');
  });
});
