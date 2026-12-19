import type { AppConfig } from '../config.js';
import type { DispatchEmail } from './formatter.js';

export const DISPATCH_EMAIL = 'contact@central-taxi.fr';

export type EmailResult =
  | { ok: true; messageId: string; dryRun?: false }
  | { ok: false; errorCode: string; dryRun?: boolean };

export async function sendDispatchEmail(
  mail: DispatchEmail,
  config: Pick<AppConfig, 'brevoApiKey' | 'emailFrom' | 'dryRunEmail'>,
  fetchImpl: typeof fetch = fetch,
): Promise<EmailResult> {
  if (config.dryRunEmail) return { ok: false, errorCode: 'EMAIL_DRY_RUN', dryRun: true };
  if (!config.brevoApiKey || !config.emailFrom) return { ok: false, errorCode: 'EMAIL_CONFIG' };

  // Avoid issuing a second request if a timeout leaves acceptance uncertain.
  try {
    const response = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': config.brevoApiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        sender: { name: 'Sophie – Central Taxi', email: config.emailFrom },
        to: [{ email: DISPATCH_EMAIL }],
        subject: mail.subject,
        textContent: mail.textContent,
      }),
    });
    if (!response.ok) return { ok: false, errorCode: `BREVO_EMAIL_${response.status}` };
    const data = await response.json() as { messageId?: unknown };
    if (typeof data?.messageId !== 'string' || !data.messageId.trim()) {
      return { ok: false, errorCode: 'EMAIL_NOT_ACKNOWLEDGED' };
    }
    return { ok: true, messageId: data.messageId };
  } catch {
    return { ok: false, errorCode: 'EMAIL_TIMEOUT_OR_NETWORK' };
  }
}
