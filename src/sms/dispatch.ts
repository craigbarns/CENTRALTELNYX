import type { AppConfig } from '../config.js';
import { sendDispatchSms, type SmsSendResult } from './telnyx-client.js';
import { sendBrevoSms } from './brevo-client.js';

export async function dispatchSms(
  text: string,
  config: AppConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<SmsSendResult> {
  if (config.smsProvider === 'brevo' && config.brevoApiKey) {
    return sendBrevoSms(
      text,
      {
        brevoApiKey: config.brevoApiKey,
        dispatchPhoneNumber: config.dispatchPhoneNumber,
        smsFrom: config.telnyxSmsFrom,
        dryRunSms: config.dryRunSms,
      },
      fetchImpl,
    );
  }
  return sendDispatchSms(text, config, fetchImpl);
}
