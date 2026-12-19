import { buildTelnyxToolDefinitions } from '../tools/schemas.js';
import { SOPHIE_ASSISTANT_NAME, SOPHIE_GREETING } from '../telnyx/assistant-config.js';

export interface BuildVapiAssistantOptions {
  systemPrompt: string;
  toolAddendum: string;
  publicBaseUrl: string;
  serverCredentialId?: string;
  model?: string;
  voiceId?: string;
  recordingEnabled?: boolean;
}

export function buildVapiAssistantPayload(
  opts: BuildVapiAssistantOptions,
): Record<string, unknown> {
  const base = opts.publicBaseUrl.replace(/\/+$/, '');
  const webhookUrl = `${base}/webhooks/vapi`;

  // Adapt dynamic placeholders cleanly for Vapi's Liquid templates in Europe/Paris
  const vapiAddendum = opts.toolAddendum
    .replace(
      '{{current_datetime_paris}} ({{current_date_iso_paris}})',
      '{{"now" | date: "%A %d %B %Y, %H:%M", "Europe/Paris"}}',
    )
    .replaceAll('{{caller_phone}}', '{{customer.number}}')
    .replaceAll('{{transfer_available}}', 'non');

  const fullPrompt = `${opts.systemPrompt.trim()}\n\n${vapiAddendum.trim()}\n`;

  const serverConfig: Record<string, unknown> = {
    url: webhookUrl,
    timeoutSeconds: 10,
  };
  if (opts.serverCredentialId) {
    serverConfig.credentialId = opts.serverCredentialId;
  }

  // Reuse the exact 5 validated tool schemas from Telnyx definitions
  const telnyxTools = buildTelnyxToolDefinitions({
    publicBaseUrl: base,
    webhookSecret: 'placeholder-not-used-in-vapi',
  });

  const vapiTools = telnyxTools
    .filter((t) => t.type === 'webhook')
    .map((t) => {
      const w = t.webhook as {
        name: string;
        description: string;
        body_parameters: Record<string, unknown>;
      };
      return {
        type: 'function',
        async: false,
        function: {
          name: w.name,
          description: w.description,
          parameters: w.body_parameters,
        },
        server: serverConfig,
      };
    });

  return {
    name: SOPHIE_ASSISTANT_NAME,
    firstMessage: SOPHIE_GREETING,
    firstMessageMode: 'assistant-speaks-first',
    endCallFunctionEnabled: true,
    endCallMessage:
      "Merci d'avoir appelé Central Taxi. Je vous souhaite une excellente journée. Au revoir.",
    maxDurationSeconds: 900,
    silenceTimeoutSeconds: 30,
    backgroundDenoisingEnabled: true,
    transcriber: {
      provider: 'deepgram',
      model: 'nova-3',
      language: 'fr',
      smartFormat: true,
      keyterm: [
        'Central Taxi',
        'CPAM',
        'Paoli-Calmettes',
        'Timone',
        'Saint-Menet',
        'Conception',
        'Clairval',
        'Sainte-Marguerite',
        'Aubagne',
        'Allauch',
        'Plan-de-Cuques',
        'chimiothérapie',
        'radiothérapie',
        'dialyse',
      ],
    },
    voice: {
      provider: 'cartesia',
      model: 'sonic-3',
      voiceId: opts.voiceId ?? '65b25c5d-ff07-4687-a04c-da2f43ef6fa9',
      language: 'fr',
      fallbackPlan: {
        voices: [
          {
            provider: 'cartesia',
            model: 'sonic-2',
            voiceId: opts.voiceId ?? '65b25c5d-ff07-4687-a04c-da2f43ef6fa9',
            language: 'fr',
          },
        ],
      },
    },
    model: {
      provider: 'openai',
      model: opts.model ?? 'gpt-4.1',
      temperature: 0.2,
      maxTokens: 600,
      messages: [
        {
          role: 'system',
          content: fullPrompt,
        },
      ],
      tools: vapiTools,
    },
    startSpeakingPlan: {
      waitSeconds: 0.7,
      transcriptionEndpointingPlan: {
        onPunctuationSeconds: 0.5,
        onNoPunctuationSeconds: 1.5,
        onNumberSeconds: 1.2,
      },
    },
    stopSpeakingPlan: {
      numWords: 2,
      voiceSeconds: 0.3,
      backoffSeconds: 1.0,
    },
    artifactPlan: {
      recordingEnabled: opts.recordingEnabled ?? false,
      transcriptPlan: {
        enabled: opts.recordingEnabled ?? false,
      },
    },
    serverMessages: ['tool-calls', 'status-update'],
    server: serverConfig,
  };
}
