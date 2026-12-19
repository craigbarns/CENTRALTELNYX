import { buildTelnyxToolDefinitions } from '../tools/schemas.js';

export const SOPHIE_ASSISTANT_NAME = 'Sophie - Central Taxi';
export const SOPHIE_GREETING =
  'Bonjour, Central Taxi, Sophie, votre assistante virtuelle. Comment puis-je vous aider ?';

export interface BuildAssistantPayloadOptions {
  systemPrompt: string;
  toolAddendum: string;
  publicBaseUrl: string;
  webhookSecret: string;
  model: string;
  voiceId: string;
  dataRetention: boolean;
  transfer?: {
    from: string;
    to: string;
  };
}

export function buildAssistantPayload(
  opts: BuildAssistantPayloadOptions,
): Record<string, unknown> {
  const base = opts.publicBaseUrl.replace(/\/+$/, '');
  const instructions = `${opts.systemPrompt.trim()}\n\n${opts.toolAddendum.trim()}\n`;

  const tools = buildTelnyxToolDefinitions({
    publicBaseUrl: base,
    webhookSecret: opts.webhookSecret,
    transfer: opts.transfer
      ? {
          from: opts.transfer.from,
          to: opts.transfer.to,
          targetName: 'Responsable Central Taxi',
        }
      : undefined,
  });

  return {
    name: SOPHIE_ASSISTANT_NAME,
    description:
      'Receptionniste telephonique virtuelle francophone pour Central Taxi Marseille (transport medical assis conventionne CPAM).',
    model: opts.model,
    instructions,
    greeting: SOPHIE_GREETING,
    enabled_features: ['telephony'],
    voice_settings: {
      voice: opts.voiceId,
      voice_speed: 0.95,
    },
    transcription: {
      model: 'deepgram/nova-3',
      language: 'fr',
      settings: {
        eot_timeout_ms: 4500,
      },
    },
    telephony_settings: {
      noise_suppression: 'krisp',
      supports_unauthenticated_web_calls: false,
      time_limit_secs: 900,
      user_idle_timeout_secs: 30,
      recording_settings: {
        enabled: false,
      },
    },
    privacy_settings: {
      data_retention: opts.dataRetention,
    },
    interruption_settings: {
      enable: true,
      disable_greeting_interruption: false,
      start_speaking_plan: {
        wait_seconds: 0.7,
        transcription_endpointing_plan: {
          on_punctuation_seconds: 0.5,
          on_no_punctuation_seconds: 1.5,
          on_number_seconds: 1.2,
        },
      },
    },
    dynamic_variables_webhook_url: `${base}/webhooks/telnyx/init`,
    dynamic_variables_webhook_timeout_ms: 3000,
    dynamic_variables: {
      current_datetime_paris: 'non renseigne',
      current_date_iso_paris: 'non renseigne',
      current_day_paris: 'non renseigne',
      caller_phone: 'inconnu',
      transfer_available: opts.transfer ? 'oui' : 'non',
    },
    tools,
  };
}
