import crypto from 'node:crypto';
import type { AppConfig } from '../config.js';

export type SmsSendResult =
  | { ok: true; messageId: string; dryRun?: boolean }
  | { ok: false; errorCode: string; httpStatus?: number; retryable: boolean };

export type DispatchSmsConfig = Pick<
  AppConfig,
  | 'telnyxApiKey'
  | 'dispatchPhoneNumber'
  | 'telnyxMessagingProfileId'
  | 'telnyxSmsFrom'
  | 'dryRunSms'
>;

const TELNYX_MESSAGES_URL = 'https://api.telnyx.com/v2/messages';
const REQUEST_TIMEOUT_MS = 8000;
const RETRY_DELAY_MS = 300;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sendDispatchSms(
  text: string,
  config: DispatchSmsConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<SmsSendResult> {
  if (config.dryRunSms) {
    return {
      ok: true,
      messageId: `dry-run-${crypto.randomUUID()}`,
      dryRun: true,
    };
  }

  const payload = JSON.stringify({
    from: config.telnyxSmsFrom,
    to: config.dispatchPhoneNumber,
    text,
    messaging_profile_id: config.telnyxMessagingProfileId,
  });

  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetchImpl(TELNYX_MESSAGES_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.telnyxApiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: payload,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (response.ok) {
        const json = (await response.json().catch(() => ({}))) as {
          data?: { id?: string };
        };
        const messageId = json.data?.id ?? `telnyx-accepted-${crypto.randomUUID()}`;
        return { ok: true, messageId };
      }

      const status = response.status;
      if (status >= 500 && attempt < maxAttempts) {
        await sleep(RETRY_DELAY_MS);
        continue;
      }

      return {
        ok: false,
        errorCode: `TELNYX_${status}`,
        httpStatus: status,
        retryable: status >= 500,
      };
    } catch {
      if (attempt < maxAttempts) {
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      return {
        ok: false,
        errorCode: 'SMS_TIMEOUT_OR_NETWORK',
        retryable: true,
      };
    }
  }

  return {
    ok: false,
    errorCode: 'SMS_DELIVERY_FAILED',
    retryable: true,
  };
}
