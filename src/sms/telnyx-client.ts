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

export interface SendDispatchSmsOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const TELNYX_MESSAGES_URL = 'https://api.telnyx.com/v2/messages';
// Total deadline strictly below Telnyx tool webhook timeout_ms (10000ms) to avoid split-brain SMS delivery
export const SMS_TOTAL_BUDGET_MS = 8500;
const PER_ATTEMPT_CAP_MS = 4500;
const RETRY_DELAY_MS = 300;
const MIN_RETRY_REMAINING_MS = 1500;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sendDispatchSms(
  text: string,
  config: DispatchSmsConfig,
  fetchImpl: typeof fetch = fetch,
  opts: SendDispatchSmsOptions = {},
): Promise<SmsSendResult> {
  if (config.dryRunSms) {
    return {
      ok: true,
      messageId: `dry-run-${crypto.randomUUID()}`,
      dryRun: true,
    };
  }

  const now = opts.now ?? Date.now;
  const sleepFn = opts.sleep ?? defaultSleep;
  const deadline = now() + SMS_TOTAL_BUDGET_MS;

  const payload = JSON.stringify({
    from: config.telnyxSmsFrom,
    to: config.dispatchPhoneNumber,
    text,
    messaging_profile_id: config.telnyxMessagingProfileId,
  });

  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      return {
        ok: false,
        errorCode: 'SMS_TIMEOUT_OR_NETWORK',
        retryable: true,
      };
    }

    const attemptTimeoutMs = Math.max(500, Math.min(PER_ATTEMPT_CAP_MS, remainingMs));

    try {
      const response = await fetchImpl(TELNYX_MESSAGES_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.telnyxApiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: payload,
        signal: AbortSignal.timeout(attemptTimeoutMs),
      });

      if (response.ok) {
        const json = (await response.json().catch(() => ({}))) as {
          data?: { id?: string };
        };
        const messageId = json.data?.id ?? `telnyx-accepted-${crypto.randomUUID()}`;
        return { ok: true, messageId };
      }

      const status = response.status;
      const canRetry =
        status >= 500 &&
        attempt < maxAttempts &&
        deadline - now() - RETRY_DELAY_MS >= MIN_RETRY_REMAINING_MS;

      if (canRetry) {
        await sleepFn(RETRY_DELAY_MS);
        continue;
      }

      return {
        ok: false,
        errorCode: `TELNYX_${status}`,
        httpStatus: status,
        retryable: status >= 500,
      };
    } catch {
      const canRetry =
        attempt < maxAttempts &&
        deadline - now() - RETRY_DELAY_MS >= MIN_RETRY_REMAINING_MS;

      if (canRetry) {
        await sleepFn(RETRY_DELAY_MS);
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
