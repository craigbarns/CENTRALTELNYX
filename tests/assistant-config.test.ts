import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { buildAssistantPayload, SOPHIE_GREETING } from '../src/telnyx/assistant-config.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const systemPrompt = fs.readFileSync(path.join(ROOT, 'prompts/sophie-system-prompt.md'), 'utf8');
const toolAddendum = fs.readFileSync(path.join(ROOT, 'prompts/tool-addendum.md'), 'utf8');

describe('buildAssistantPayload', () => {
  it('embeds verbatim system prompt + addendum, exact greeting, French voice/STT, and RGPD defaults', () => {
    const payload = buildAssistantPayload({
      systemPrompt,
      toolAddendum,
      publicBaseUrl: 'https://sophie.up.railway.app',
      webhookSecret: 'secret-token-123456',
      model: 'openai/gpt-4.1',
      voiceId: 'Telnyx.Ultra.045b0ec6-3bed-4bc8-b797-b90a7bb5b445',
      dataRetention: false,
    });

    expect(payload.name).toBe('Sophie - Central Taxi');
    expect(payload.greeting).toBe(SOPHIE_GREETING);
    expect(payload.greeting).toBe(
      'Bonjour, Central Taxi, Sophie, votre assistante virtuelle. Comment puis-je vous aider ?',
    );
    expect(String(payload.instructions).startsWith(systemPrompt.trim())).toBe(true);
    expect(String(payload.instructions)).toContain('{{current_datetime_paris}}');
    expect(String(payload.instructions)).toContain('{{transfer_available}}');
    expect(String(payload.instructions)).toMatch(/callback_phone.*\{\{caller_phone\}\}/i);

    const voice = payload.voice_settings as Record<string, unknown>;
    expect(voice.voice).toBe('Telnyx.Ultra.045b0ec6-3bed-4bc8-b797-b90a7bb5b445');

    const transcription = payload.transcription as Record<string, unknown>;
    expect(transcription.language).toBe('fr');

    const privacy = payload.privacy_settings as Record<string, unknown>;
    expect(privacy.data_retention).toBe(false);

    const telephony = payload.telephony_settings as {
      recording_settings?: { record_channels?: string; enabled?: boolean };
    };
    expect(telephony.recording_settings?.enabled).toBe(false);

    expect(payload.dynamic_variables_webhook_url).toBe(
      'https://sophie.up.railway.app/webhooks/telnyx/init',
    );
    expect(payload.dynamic_variables_webhook_timeout_ms).toBe(3000);

    const interruption = payload.interruption_settings as {
      start_speaking_plan: {
        wait_seconds: number;
        transcription_endpointing_plan: {
          on_punctuation_seconds: number;
          on_no_punctuation_seconds: number;
          on_number_seconds: number;
        };
      };
    };
    expect(interruption.start_speaking_plan.wait_seconds).toBeGreaterThanOrEqual(0.6);
    expect(
      interruption.start_speaking_plan.transcription_endpointing_plan.on_number_seconds,
    ).toBeGreaterThanOrEqual(1.0);
    expect(
      interruption.start_speaking_plan.transcription_endpointing_plan.on_no_punctuation_seconds,
    ).toBeGreaterThanOrEqual(1.2);

    const tools = payload.tools as Array<Record<string, unknown>>;
    expect(tools.filter((t) => t.type === 'webhook')).toHaveLength(5);
    for (const w of tools.filter((t) => t.type === 'webhook')) {
      expect(w.timeout_ms).toBe(10000);
    }
    expect(tools.filter((t) => t.type === 'hangup')).toHaveLength(1);
    expect(tools.filter((t) => t.type === 'transfer')).toHaveLength(0);
  });

  it('includes transfer tool only when transfer config is explicitly provided', () => {
    const payload = buildAssistantPayload({
      systemPrompt,
      toolAddendum,
      publicBaseUrl: 'https://sophie.up.railway.app/',
      webhookSecret: 'secret-token-123456',
      model: 'openai/gpt-4.1',
      voiceId: 'Telnyx.Ultra.045b0ec6-3bed-4bc8-b797-b90a7bb5b445',
      dataRetention: true,
      transfer: {
        from: '+33974000001',
        to: '+33600000002',
      },
    });

    const privacy = payload.privacy_settings as Record<string, unknown>;
    expect(privacy.data_retention).toBe(true);

    const tools = payload.tools as Array<Record<string, unknown>>;
    expect(tools.filter((t) => t.type === 'transfer')).toHaveLength(1);
  });
});
