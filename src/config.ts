import { z } from 'zod';

export type SmsProvider = 'telnyx' | 'brevo';

export interface AppConfig {
  port: number;
  telnyxApiKey: string;
  telnyxPublicKey: string;
  webhookSecret: string;
  dispatchPhoneNumber: string;
  telnyxMessagingProfileId: string;
  telnyxSmsFrom: string;
  smsProvider: SmsProvider;
  dispatchChannel?: 'email' | 'sms';
  emailFrom?: string;
  dryRunEmail?: boolean;
  brevoApiKey?: string;
  transferPhoneNumber?: string;
  telnyxFromNumber?: string;
  transferAvailable: boolean;
  dryRunSms: boolean;
  telnyxAiModel: string;
  telnyxVoiceId: string;
  telnyxDataRetention: boolean;
  publicBaseUrl?: string;
  telnyxAssistantId?: string;
}

const E164_REGEX = /^\+[1-9]\d{6,14}$/;
const ALPHANUMERIC_SENDER_REGEX = /^(?=.*[A-Za-z])[A-Za-z0-9]{1,11}$/;

export function normalizeE164(raw: string): string {
  const cleaned = raw.trim().replace(/[\s.\-()]/g, '');
  if (cleaned.startsWith('00')) {
    const converted = `+${cleaned.slice(2)}`;
    if (!E164_REGEX.test(converted)) {
      throw new Error(`Invalid E.164 phone number: ${raw}`);
    }
    return converted;
  }
  if (/^0[1-9]\d{8}$/.test(cleaned)) {
    return `+33${cleaned.slice(1)}`;
  }
  if (!E164_REGEX.test(cleaned)) {
    throw new Error(`Invalid E.164 phone number: ${raw}`);
  }
  return cleaned;
}

const emptyToUndefined = (val: unknown): unknown => {
  if (typeof val === 'string' && val.trim() === '') return undefined;
  return val;
};

const envBool = (defaultValue: boolean) =>
  z.preprocess((val) => {
    if (val === undefined || val === null || val === '') return defaultValue;
    if (typeof val === 'boolean') return val;
    const normalized = String(val).trim().toLowerCase();
    if (['true', '1', 'yes', 'oui'].includes(normalized)) return true;
    if (['false', '0', 'no', 'non'].includes(normalized)) return false;
    return val;
  }, z.boolean());

const smsFromSchema = z
  .string()
  .trim()
  .refine(
    (val) => E164_REGEX.test(val) || ALPHANUMERIC_SENDER_REGEX.test(val),
    'TELNYX_SMS_FROM must be a valid E.164 number or a France-compliant 1-11 char ASCII alphanumeric sender ID (no spaces/accents, at least one letter)',
  );

const rawEnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  TELNYX_API_KEY: z.string().trim().min(1, 'TELNYX_API_KEY is required'),
  TELNYX_PUBLIC_KEY: z.string().trim().min(1, 'TELNYX_PUBLIC_KEY is required'),
  WEBHOOK_SECRET: z.string().trim().min(12, 'WEBHOOK_SECRET must be at least 12 characters'),
  DISPATCH_PHONE_NUMBER: z.string().trim().default('+33638518137'),
  TELNYX_MESSAGING_PROFILE_ID: z.string().trim().min(1, 'TELNYX_MESSAGING_PROFILE_ID is required'),
  TELNYX_SMS_FROM: smsFromSchema.default('CentralTaxi'),
  SMS_PROVIDER: z.preprocess(emptyToUndefined, z.enum(['telnyx', 'brevo']).optional()),
  BREVO_API_KEY: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  DISPATCH_CHANNEL: z.enum(['email', 'sms']).default('sms'),
  EMAIL_FROM: z.preprocess(emptyToUndefined, z.string().trim().email().optional()),
  DRY_RUN_EMAIL: envBool(false),
  TRANSFER_PHONE_NUMBER: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  TELNYX_FROM_NUMBER: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  DRY_RUN_SMS: envBool(false),
  TELNYX_AI_MODEL: z
    .preprocess(emptyToUndefined, z.string().trim().optional())
    .default('openai/gpt-4.1'),
  TELNYX_VOICE_ID: z
    .preprocess(emptyToUndefined, z.string().trim().optional())
    .default('Telnyx.Ultra.045b0ec6-3bed-4bc8-b797-b90a7bb5b445'),
  TELNYX_DATA_RETENTION: envBool(false),
  PUBLIC_BASE_URL: z.preprocess(emptyToUndefined, z.string().trim().url().optional()),
  TELNYX_ASSISTANT_ID: z.preprocess(emptyToUndefined, z.string().trim().optional()),
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = rawEnvSchema.parse(env);

  const dispatchPhoneNumber = normalizeE164(parsed.DISPATCH_PHONE_NUMBER);
  const transferPhoneNumber = parsed.TRANSFER_PHONE_NUMBER
    ? normalizeE164(parsed.TRANSFER_PHONE_NUMBER)
    : undefined;
  const telnyxFromNumber = parsed.TELNYX_FROM_NUMBER
    ? normalizeE164(parsed.TELNYX_FROM_NUMBER)
    : undefined;

  if (transferPhoneNumber && transferPhoneNumber === dispatchPhoneNumber) {
    throw new Error(
      'Anti-loop guard: TRANSFER_PHONE_NUMBER must be distinct from DISPATCH_PHONE_NUMBER to prevent an infinite call-forwarding loop.',
    );
  }

  const transferAvailable = Boolean(transferPhoneNumber && telnyxFromNumber);
  const smsProvider: SmsProvider =
    parsed.SMS_PROVIDER ?? (parsed.BREVO_API_KEY ? 'brevo' : 'telnyx');

  if (parsed.DISPATCH_CHANNEL === 'email' && !parsed.DRY_RUN_EMAIL && (!parsed.BREVO_API_KEY || !parsed.EMAIL_FROM)) {
    throw new Error('BREVO_API_KEY and EMAIL_FROM are required when DISPATCH_CHANNEL=email.');
  }
  if (parsed.DISPATCH_CHANNEL === 'sms' && smsProvider === 'brevo' && !parsed.BREVO_API_KEY) {
    throw new Error('BREVO_API_KEY is required when SMS_PROVIDER=brevo.');
  }

  return {
    port: parsed.PORT,
    telnyxApiKey: parsed.TELNYX_API_KEY,
    telnyxPublicKey: parsed.TELNYX_PUBLIC_KEY,
    webhookSecret: parsed.WEBHOOK_SECRET,
    dispatchPhoneNumber,
    telnyxMessagingProfileId: parsed.TELNYX_MESSAGING_PROFILE_ID,
    telnyxSmsFrom: parsed.TELNYX_SMS_FROM,
    smsProvider,
    dispatchChannel: parsed.DISPATCH_CHANNEL,
    emailFrom: parsed.EMAIL_FROM,
    dryRunEmail: parsed.DRY_RUN_EMAIL,
    brevoApiKey: parsed.BREVO_API_KEY,
    transferPhoneNumber,
    telnyxFromNumber,
    transferAvailable,
    dryRunSms: parsed.DRY_RUN_SMS,
    telnyxAiModel: parsed.TELNYX_AI_MODEL,
    telnyxVoiceId: parsed.TELNYX_VOICE_ID,
    telnyxDataRetention: parsed.TELNYX_DATA_RETENTION,
    publicBaseUrl: parsed.PUBLIC_BASE_URL?.replace(/\/+$/, ''),
    telnyxAssistantId: parsed.TELNYX_ASSISTANT_ID,
  };
}
