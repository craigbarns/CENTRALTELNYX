import { describe, it, expect } from 'vitest';
import {
  TOOL_NAMES,
  isToolName,
  validateToolPayload,
  buildTelnyxToolDefinitions,
} from '../src/tools/schemas.js';

describe('validateToolPayload', () => {
  it.each(['06 39 98 00 42', '+33 6 39 98 00 42', '0033 6 39 98 00 42', '+32 470 12 34 56'])(
    'accepts a complete callback phone %s',
    (callback_phone) => {
      const result = validateToolPayload('demander_rappel_responsable', {
        callback_phone, urgency: 'normale', reason: 'tarif', summary: 'Demande de tarif',
      });
      expect(result.ok).toBe(true);
    },
  );

  it('recognizes all 5 valid tool names and rejects unknown names', () => {
    expect(TOOL_NAMES).toHaveLength(5);
    for (const name of TOOL_NAMES) {
      expect(isToolName(name)).toBe(true);
    }
    expect(isToolName('send_sms')).toBe(false);
  });

  it('validates all 5 tools with clean payloads', () => {
    const r1 = validateToolPayload('enregistrer_reservation', {
      patient_name: 'Mme Dupont Marie',
      callback_phone: '06 12 34 56 78',
      transport_date: '22/12/2026',
      appointment_time: '10h30',
      pickup_address: '12 rue de la Republique, 13002 Marseille',
      destination_facility: 'Institut Paoli-Calmettes',
      needs_return: 'oui',
      has_prescription: 'oui',
      trip_frequency: 'ponctuel',
    });
    expect(r1.ok).toBe(true);

    const r2 = validateToolPayload('demander_retour_hopital', {
      patient_name: 'M. Martin Paul',
      facility_name: 'Hopital de la Timone',
      meeting_point: 'Entree principale',
      ready_now: true,
    });
    expect(r2.ok).toBe(true);

    const r3 = validateToolPayload('signaler_retard_chauffeur', {
      patient_name: 'Mme Moreau Anne',
      pickup_address: '45 bd Michelet, 13008 Marseille',
      scheduled_time: '09h00',
      appointment_at_risk: true,
    });
    expect(r3.ok).toBe(true);

    const r4 = validateToolPayload('modifier_ou_annuler_transport', {
      action: 'modification',
      patient_name: 'M. Blanc Luc',
      original_trip_details: '23/12 14h00 Hopital Nord',
      requested_change: 'Decaler a 15h00',
    });
    expect(r4.ok).toBe(true);

    const r5 = validateToolPayload('demander_rappel_responsable', {
      callback_phone: '0677889900',
      urgency: 'haute',
      reason: 'tarif',
      summary: 'Demande de tarif Aix-Marseille',
    });
    expect(r5.ok).toBe(true);
  });

  it('handles LLM quirks: null optionals, French string booleans, and strips unknown keys', () => {
    const resa = validateToolPayload('enregistrer_reservation', {
      patient_name: '  Mme Dupont  ',
      callback_phone: '0612345678',
      transport_date: '22/12/2026',
      appointment_time: '10h30',
      pickup_time: null,
      pickup_address: '12 rue Test',
      destination_facility: 'Timone',
      destination_address: null,
      needs_return: 'OUI',
      has_prescription: 'non',
      trip_frequency: 'ponctuel',
      unexpected_llm_key: 'ignore-me',
    });
    expect(resa.ok).toBe(true);
    if (resa.ok && resa.data.tool === 'enregistrer_reservation') {
      expect(resa.data.payload.patient_name).toBe('Mme Dupont');
      expect(resa.data.payload.pickup_time).toBeUndefined();
      expect('unexpected_llm_key' in resa.data.payload).toBe(false);
    }

    const ret = validateToolPayload('demander_retour_hopital', {
      patient_name: 'M. Martin',
      facility_name: 'Timone',
      meeting_point: 'Hall',
      ready_now: 'oui',
    });
    expect(ret.ok).toBe(true);
    if (ret.ok && ret.data.tool === 'demander_retour_hopital') {
      expect(ret.data.payload.ready_now).toBe(true);
    }

    const retard = validateToolPayload('signaler_retard_chauffeur', {
      patient_name: 'Mme Moreau',
      pickup_address: '45 bd Michelet',
      scheduled_time: '09h00',
      appointment_at_risk: 'true',
    });
    expect(retard.ok).toBe(true);
    if (retard.ok && retard.data.tool === 'signaler_retard_chauffeur') {
      expect(retard.data.payload.appointment_at_risk).toBe(true);
    }
  });

  it('rejects whitespace-only required strings with explicit issues', () => {
    const res = validateToolPayload('demander_retour_hopital', {
      patient_name: '   ',
      facility_name: 'Timone',
      meeting_point: 'Entree',
      ready_now: true,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.length).toBeGreaterThan(0);
      expect(res.issues.join(' ')).toMatch(/patient_name/i);
    }
  });

  it('accepts verbose free-text fields (> 200 chars) by cleanly capping instead of failing validation', () => {
    const longSchedule = 'Lundi matin 8h30, mercredi apres-midi 14h00, vendredi matin 9h00 pendant 6 semaines - '.repeat(4);
    expect(longSchedule.length).toBeGreaterThan(250);

    const resa = validateToolPayload('enregistrer_reservation', {
      patient_name: 'Mme Dupont Marie',
      callback_phone: '06 12 34 56 78',
      transport_date: '22/12/2026',
      appointment_time: '10h30',
      pickup_address: '12 rue de la Republique, 13002 Marseille',
      destination_facility: 'Institut Paoli-Calmettes',
      needs_return: 'oui',
      has_prescription: 'oui',
      trip_frequency: 'regulier',
      recurring_schedule: longSchedule,
      assistance_needs: 'Fauteuil pliant et accompagnant '.repeat(12),
    });
    expect(resa.ok).toBe(true);

    const cb = validateToolPayload('demander_rappel_responsable', {
      callback_phone: '0677889900',
      urgency: 'normale',
      reason: 'dossier_complexe',
      summary: 'Explication detaillee du dossier medical administratif sans numero secu '.repeat(8),
    });
    expect(cb.ok).toBe(true);
  });
});

describe('buildTelnyxToolDefinitions', () => {
  it('builds 5 webhook tools + hangup and omits transfer when transfer config is absent', () => {
    const tools = buildTelnyxToolDefinitions({
      publicBaseUrl: 'https://sophie.up.railway.app',
      webhookSecret: 'sec-123456789012',
    });
    expect(tools).toHaveLength(6);
    const webhooks = tools.filter((t) => t.type === 'webhook');
    const hangups = tools.filter((t) => t.type === 'hangup');
    const transfers = tools.filter((t) => t.type === 'transfer');

    expect(webhooks).toHaveLength(5);
    expect(hangups).toHaveLength(1);
    expect(transfers).toHaveLength(0);

    for (const w of webhooks) {
      const def = w.webhook as Record<string, unknown>;
      expect(def.async).toBe(false);
      expect(def.method).toBe('POST');
      expect(String(def.url)).toMatch(/^https:\/\/sophie\.up\.railway\.app\/webhooks\/tools\//);
      const headers = def.headers as Array<{ name: string; value: string }>;
      expect(headers.some((h) => h.name === 'X-Webhook-Secret' && h.value === 'sec-123456789012')).toBe(true);
      const bodyParams = def.body_parameters as { properties: Record<string, unknown> };
      expect(bodyParams.properties).not.toHaveProperty('to');
      expect(bodyParams.properties).not.toHaveProperty('recipient');
      expect(bodyParams.properties).not.toHaveProperty('dispatch_phone');
    }
  });

  it('includes transfer tool targeting the distinct configured number when transfer is provided', () => {
    const tools = buildTelnyxToolDefinitions({
      publicBaseUrl: 'https://sophie.up.railway.app',
      webhookSecret: 'sec-123456789012',
      transfer: {
        from: '+33974000001',
        to: '+33600000002',
        targetName: 'Responsable Central Taxi',
      },
    });
    expect(tools).toHaveLength(7);
    const transferTool = tools.find((t) => t.type === 'transfer') as Record<string, unknown>;
    expect(transferTool).toBeDefined();
    const transferDef = transferTool.transfer as { from: string; targets: Array<{ name: string; to: string }> };
    expect(transferDef.from).toBe('+33974000001');
    expect(transferDef.targets[0]?.to).toBe('+33600000002');
  });
});
