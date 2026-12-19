import { describe, it, expect, vi } from 'vitest';
import { sendDispatchSms, SMS_TOTAL_BUDGET_MS } from '../src/sms/telnyx-client.js';

const baseConfig = {
  telnyxApiKey: 'KEY_TEST_123',
  dispatchPhoneNumber: '+33638518137',
  telnyxMessagingProfileId: 'prof-abc',
  telnyxSmsFrom: 'CentralTaxi',
  dryRunSms: false,
};

describe('sendDispatchSms', () => {
  it('sends locked dispatch SMS via Telnyx Messaging API v2 and returns messageId', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    const fakeFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(JSON.stringify({ data: { id: 'msg-uuid-1' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const res = await sendDispatchSms('[NOUVELLE RESA] Test', baseConfig, fakeFetch);
    expect(res).toEqual({ ok: true, messageId: 'msg-uuid-1' });
    expect(capturedUrl).toBe('https://api.telnyx.com/v2/messages');
    expect(capturedInit?.method).toBe('POST');
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer KEY_TEST_123');
    const body = JSON.parse(String(capturedInit?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      from: 'CentralTaxi',
      to: '+33638518137',
      text: '[NOUVELLE RESA] Test',
      messaging_profile_id: 'prof-abc',
    });
  });

  it('retries once on transient 502 and succeeds on attempt 2', async () => {
    let calls = 0;
    const fakeFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('Bad Gateway', { status: 502 });
      }
      return new Response(JSON.stringify({ data: { id: 'msg-retry-ok' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const res = await sendDispatchSms('Test retry', baseConfig, fakeFetch);
    expect(calls).toBe(2);
    expect(res).toEqual({ ok: true, messageId: 'msg-retry-ok' });
  });

  it('does NOT retry on 4xx client/account error (e.g. 403)', async () => {
    const spy = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ errors: [{ code: '10038', detail: 'Not permitted' }] }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const res = await sendDispatchSms('Test 403', baseConfig, spy);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(res).toEqual({
      ok: false,
      errorCode: 'TELNYX_403',
      httpStatus: 403,
      retryable: false,
    });
  });

  it('retries once on network error/timeout and returns retryable failure', async () => {
    const spy = vi.fn<typeof fetch>(async () => {
      throw new Error('AbortError: timeout');
    });

    const res = await sendDispatchSms('Test timeout', baseConfig, spy);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(res).toEqual({
      ok: false,
      errorCode: 'SMS_TIMEOUT_OR_NETWORK',
      retryable: true,
    });
  });

  it('supports DRY_RUN_SMS without calling fetch', async () => {
    const spy = vi.fn<typeof fetch>();
    const res = await sendDispatchSms(
      'Dry run message',
      { ...baseConfig, dryRunSms: true },
      spy,
    );
    expect(spy).not.toHaveBeenCalled();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.dryRun).toBe(true);
      expect(res.messageId).toMatch(/^dry-run-/);
    }
  });

  it('keeps total SMS dispatch + retry budget strictly below Telnyx 10s webhook timeout and skips retry when budget is nearly exhausted', async () => {
    expect(SMS_TOTAL_BUDGET_MS).toBeLessThanOrEqual(9000);

    let nowMs = 1000;
    const spy = vi.fn<typeof fetch>(async () => {
      // Simulate attempt 1 taking 7500ms before returning 502 (only 1000ms left in budget)
      nowMs += 7500;
      return new Response('Bad Gateway', { status: 502 });
    });

    const res = await sendDispatchSms('Slow 502', baseConfig, spy, { now: () => nowMs });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(res).toEqual({
      ok: false,
      errorCode: 'TELNYX_502',
      httpStatus: 502,
      retryable: true,
    });
  });
});
