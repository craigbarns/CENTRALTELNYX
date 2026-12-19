import { describe, it, expect, vi } from 'vitest';
import { sendBrevoSms } from '../src/sms/brevo-client.js';

describe('sendBrevoSms', () => {
  it('sends transactional SMS via Brevo v3 API with recipient stripped of + and returns messageId', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    const fakeFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(JSON.stringify({ messageId: 987654321, remainingCredits: 99 }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const res = await sendBrevoSms(
      '[NOUVELLE RESA] Central Taxi',
      {
        brevoApiKey: 'xkeysib-test-123',
        dispatchPhoneNumber: '+33638518137',
        smsFrom: 'CentralTaxi',
        dryRunSms: false,
      },
      fakeFetch,
    );

    expect(res).toEqual({ ok: true, messageId: '987654321' });
    expect(capturedUrl).toBe('https://api.brevo.com/v3/transactionalSMS/send');
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers['api-key']).toBe('xkeysib-test-123');
    const body = JSON.parse(String(capturedInit?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      sender: 'CentralTaxi',
      recipient: '33638518137',
      content: '[NOUVELLE RESA] Central Taxi',
      type: 'transactional',
      unicodeEnabled: false,
    });
  });

  it('does NOT retry on 401/400 and returns non-retryable failure', async () => {
    const spy = vi.fn<typeof fetch>(async () => new Response('Unauthorized', { status: 401 }));
    const res = await sendBrevoSms(
      'Test 401',
      {
        brevoApiKey: 'bad-key',
        dispatchPhoneNumber: '+33638518137',
        smsFrom: 'CentralTaxi',
        dryRunSms: false,
      },
      spy,
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(res).toEqual({
      ok: false,
      errorCode: 'BREVO_401',
      httpStatus: 401,
      retryable: false,
    });
  });

  it('retries once on 503 within budget and succeeds', async () => {
    let calls = 0;
    const fakeFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) return new Response('Unavailable', { status: 503 });
      return new Response(JSON.stringify({ messageId: 'brevo-ok-2' }), { status: 201 });
    };

    const res = await sendBrevoSms(
      'Test retry',
      {
        brevoApiKey: 'xkeysib-ok',
        dispatchPhoneNumber: '+33638518137',
        smsFrom: 'CentralTaxi',
        dryRunSms: false,
      },
      fakeFetch,
      { sleep: async () => {} },
    );
    expect(calls).toBe(2);
    expect(res).toEqual({ ok: true, messageId: 'brevo-ok-2' });
  });
});
