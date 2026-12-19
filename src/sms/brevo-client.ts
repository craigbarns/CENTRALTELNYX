import crypto from 'node:crypto';
import type { SmsSendResult, SendDispatchSmsOptions } from './telnyx-client.js';
import { SMS_TOTAL_BUDGET_MS } from './telnyx-client.js';

export interface BrevoSmsConfig {
  brevoApiKey: string;
  dispatchPhoneNumber: string;
  smsFrom: string;
  dryRunSms: boolean;
}

const BREVO_SMS_URL = 'https://api.brevo.com/v3/transactionalSMS/send';
const PER_ATTEMPT_CAP_MS = 4500;
const RETRY_DELAY_MS = 300;
const MIN_RETRY_REMAINING_MS = 1500;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sendBrevoSms(
  text: string,
  config: BrevoSmsConfig,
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

  // Brevo expects recipient international number without leading "+"
  const recipient = config.dispatchPhoneNumber.replace(/^\+/, '');
  const payload = JSON.stringify({
    sender: config.smsFrom,
    recipient,
    content: text,
    type: 'transactional',
    unicodeEnabled: false,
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
      const response = await fetchImpl(BREVO_SMS_URL, {
        method: 'POST',
        headers: {
          'api-key': config.brevoApiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: payload,
        signal: AbortSignal.timeout(attemptTimeoutMs),
      });

      if (response.ok) {
        const json = (await response.json().catch(() => ({}))) as {
          messageId?: string | number;
        };
        const messageId =
          json.messageId !== undefined
            ? String(json.messageId)
            : `brevo-accepted-${crypto.randomUUID()}`;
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
        errorCode: `BREVO_${status}`,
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
