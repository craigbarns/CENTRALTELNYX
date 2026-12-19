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

  const fullPrompt = `${opts.systemPrompt.trim()}\n\n${opts.toolAddendum.trim()}\n`;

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
        body_parameters: { properties: Record<string, unknown>; required: string[] };
      };
      if (w.name === 'enregistrer_reservation') {
        w.description = "Transmet la demande à l'équipe. Utiliser uniquement après le résumé du trajet et l'accord explicite du patient sur ce résumé. Un accord sur le numéro ne suffit jamais.";
        w.body_parameters.properties.confirmation_trajet = {
          type: 'string',
          enum: ['trajet_confirme', 'telephone_seul', 'en_attente'],
          description: "Objet de l'accord reçu. trajet_confirme exige une réponse affirmative au résumé du trajet dans un tour distinct. Une réponse sur le numéro seul vaut telephone_seul.",
        };
        w.body_parameters.required.push('confirmation_trajet');
      }
      return {
        type: 'function',
        async: false,
        // Otherwise Vapi can insert a casual filler such as “Attends une seconde”.
        messages: [{ type: 'request-start', content: "Un instant, s'il vous plaît." }],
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
    silenceTimeoutSeconds: 40,
    hooks: [
      {
        name: 'sophie_presence',
        on: 'customer.speech.timeout',
        options: { timeoutSeconds: 12, triggerMaxCount: 1, triggerResetMode: 'onUserSpeech' },
        do: [{ type: 'say', exact: ['Je suis toujours là. Prenez votre temps, je vous écoute.'] }],
      },
    ],
    backgroundDenoisingEnabled: true,
    transcriber: {
      provider: 'deepgram',
      model: 'nova-3',
      language: 'fr',
      // Keep spoken digits without holding the turn for automatic entity formatting.
      smartFormat: false,
      numerals: true,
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
      waitSeconds: 0.45,
      transcriptionEndpointingPlan: {
        onPunctuationSeconds: 0.4,
        onNoPunctuationSeconds: 1.35,
        onNumberSeconds: 1.6,
      },
    },
    stopSpeakingPlan: {
      numWords: 2,
      interruptionPhrases: ['non', 'attendez', 'stop', 'pardon', 'je corrige'],
      acknowledgementPhrases: ['hum hum', 'très bien', "d'accord"],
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
