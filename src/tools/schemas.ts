import { z } from 'zod';
import { normalizeE164 } from '../config.js';
import type {
  ReservationSmsInput,
  HospitalReturnSmsInput,
  LateDriverSmsInput,
  ModifyCancelSmsInput,
  CallbackSmsInput,
} from '../sms/formatter.js';

export const TOOL_NAMES = [
  'enregistrer_reservation',
  'demander_retour_hopital',
  'signaler_retard_chauffeur',
  'modifier_ou_annuler_transport',
  'demander_rappel_responsable',
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export type ValidatedToolPayload =
  | { tool: 'enregistrer_reservation'; payload: ReservationSmsInput }
  | { tool: 'demander_retour_hopital'; payload: HospitalReturnSmsInput }
  | { tool: 'signaler_retard_chauffeur'; payload: LateDriverSmsInput }
  | { tool: 'modifier_ou_annuler_transport'; payload: ModifyCancelSmsInput }
  | { tool: 'demander_rappel_responsable'; payload: CallbackSmsInput };

export function isToolName(name: string): name is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(name);
}

const requiredText = (max = 500) =>
  z
    .string()
    .transform((s) => s.trim())
    .pipe(z.string().min(1, 'Champ requis vide'))
    .transform((s) => (s.length > max ? s.slice(0, max).trimEnd() : s));

// A partial dictation or an unresolved caller variable is not a callback number.
// Preserve the caller's formatting in the dispatch SMS.
const callbackPhone = z.string().trim().max(40).refine((value) => {
  try {
    const phone = normalizeE164(value);
    return !phone.startsWith('+33') || /^\+33[1-9]\d{8}$/.test(phone);
  } catch {
    return false;
  }
}, 'Numéro de rappel incomplet. Vérifier les dix chiffres en France ou le numéro international avec indicatif.');

const optionalText = (max = 500) =>
  z.preprocess((val) => {
    if (val === null || val === undefined) return undefined;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length === 0) return undefined;
      return trimmed.length > max ? trimmed.slice(0, max).trimEnd() : trimmed;
    }
    return val;
  }, z.string().optional());

const frenchBool = z.preprocess((val) => {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const norm = val
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    if (['oui', 'true', 'yes', '1', 'pret', 'prete'].includes(norm)) return true;
    if (['non', 'false', 'no', '0'].includes(norm)) return false;
  }
  return val;
}, z.boolean());

const optionalFrenchBool = z.preprocess((val) => {
  if (val === null || val === undefined || val === '') return undefined;
  return val;
}, frenchBool.optional());

function lowerNormalizedEnum<T extends readonly [string, ...string[]]>(values: T) {
  return z.preprocess((val) => {
    if (typeof val === 'string') {
      return val
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[\s-]+/g, '_');
    }
    return val;
  }, z.enum(values));
}

export const enregistrerReservationSchema = z
  .object({
    patient_name: requiredText(120),
    callback_phone: callbackPhone,
    transport_date: requiredText(80),
    appointment_time: requiredText(40),
    pickup_time: optionalText(60),
    pickup_address: requiredText(240),
    destination_facility: requiredText(180),
    destination_address: optionalText(240),
    needs_return: lowerNormalizedEnum(['oui', 'non', 'a_confirmer'] as const),
    has_prescription: lowerNormalizedEnum(['oui', 'non', 'en_cours'] as const),
    trip_frequency: lowerNormalizedEnum(['ponctuel', 'regulier'] as const),
    recurring_schedule: optionalText(200),
    assistance_needs: optionalText(240),
  })
  .strip();

export const demanderRetourHopitalSchema = z
  .object({
    patient_name: requiredText(120),
    callback_phone: optionalText(40),
    facility_name: requiredText(180),
    meeting_point: requiredText(180),
    ready_now: frenchBool,
  })
  .strip();

export const signalerRetardChauffeurSchema = z
  .object({
    patient_name: requiredText(120),
    callback_phone: optionalText(40),
    pickup_address: requiredText(240),
    scheduled_time: requiredText(40),
    appointment_at_risk: optionalFrenchBool,
    notes: optionalText(240),
  })
  .strip();

export const modifierOuAnnulerSchema = z
  .object({
    action: lowerNormalizedEnum(['modification', 'annulation'] as const),
    patient_name: requiredText(120),
    callback_phone: optionalText(40),
    original_trip_details: requiredText(240),
    requested_change: optionalText(240),
  })
  .strip();

export const demanderRappelSchema = z
  .object({
    patient_name: optionalText(120),
    callback_phone: callbackPhone,
    urgency: lowerNormalizedEnum(['haute', 'normale'] as const),
    reason: lowerNormalizedEnum([
      'transfert_indisponible',
      'transfert_echoue',
      'tarif',
      'reclamation',
      'trajet_eloigne',
      'dossier_complexe',
      'sans_pmt',
      'autre',
    ] as const),
    summary: requiredText(300),
  })
  .strip();

export function validateToolPayload(
  tool: ToolName,
  raw: unknown,
): { ok: true; data: ValidatedToolPayload } | { ok: false; issues: string[] } {
  const result = (() => {
    switch (tool) {
      case 'enregistrer_reservation':
        return enregistrerReservationSchema.safeParse(raw);
      case 'demander_retour_hopital':
        return demanderRetourHopitalSchema.safeParse(raw);
      case 'signaler_retard_chauffeur':
        return signalerRetardChauffeurSchema.safeParse(raw);
      case 'modifier_ou_annuler_transport':
        return modifierOuAnnulerSchema.safeParse(raw);
      case 'demander_rappel_responsable':
        return demanderRappelSchema.safeParse(raw);
    }
  })();

  if (!result.success) {
    return {
      ok: false,
      issues: result.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`),
    };
  }

  return {
    ok: true,
    data: { tool, payload: result.data } as ValidatedToolPayload,
  };
}

export interface BuildTelnyxToolsOptions {
  publicBaseUrl: string;
  webhookSecret: string;
  transfer?: {
    from: string;
    to: string;
    targetName: string;
  };
}

export function buildTelnyxToolDefinitions(
  opts: BuildTelnyxToolsOptions,
): Array<Record<string, unknown>> {
  const base = opts.publicBaseUrl.replace(/\/+$/, '');
  const commonHeaders = [
    { name: 'Content-Type', value: 'application/json' },
    { name: 'X-Webhook-Secret', value: opts.webhookSecret },
  ];

  const webhookTool = (
    name: ToolName,
    description: string,
    bodyParameters: Record<string, unknown>,
  ): Record<string, unknown> => ({
    type: 'webhook',
    timeout_ms: 10000,
    webhook: {
      name,
      description,
      url: `${base}/webhooks/tools/${name}`,
      method: 'POST',
      async: false,
      headers: commonHeaders,
      body_parameters: bodyParameters,
    },
  });

  const tools: Array<Record<string, unknown>> = [
    webhookTool(
      'enregistrer_reservation',
      'Transmet par SMS au responsable Central Taxi une nouvelle demande de reservation de transport medical assis (ponctuelle ou reguliere) apres reformulation et confirmation par le patient.',
      {
        type: 'object',
        properties: {
          patient_name: { type: 'string', description: 'Nom et prenom du patient.' },
          callback_phone: { type: 'string', description: 'Numero de telephone de rappel du patient.' },
          transport_date: { type: 'string', description: 'Date du transport verifiee (fuseau Europe/Paris).' },
          appointment_time: { type: 'string', description: 'Heure du rendez-vous medical.' },
          pickup_time: { type: 'string', description: 'Heure de depart souhaitee si connue.' },
          pickup_address: { type: 'string', description: 'Adresse complete de prise en charge.' },
          destination_facility: { type: 'string', description: 'Nom de l etablissement de soins de destination.' },
          destination_address: { type: 'string', description: 'Adresse de l etablissement si connue.' },
          needs_return: {
            type: 'string',
            enum: ['oui', 'non', 'a_confirmer'],
            description: 'Indique si un trajet retour est necessaire.',
          },
          has_prescription: {
            type: 'string',
            enum: ['oui', 'non', 'en_cours'],
            description: 'Indique si le patient dispose d une prescription medicale de transport (PMT).',
          },
          trip_frequency: {
            type: 'string',
            enum: ['ponctuel', 'regulier'],
            description: 'Trajet ponctuel ou transport regulier programme.',
          },
          recurring_schedule: { type: 'string', description: 'Jours et horaires concernes pour un trajet regulier.' },
          assistance_needs: {
            type: 'string',
            description: 'Besoins d assistance indispensables au transport (ex: fauteuil pliant, accompagnant). Sans diagnostic medical.',
          },
        },
        required: [
          'patient_name',
          'callback_phone',
          'transport_date',
          'appointment_time',
          'pickup_address',
          'destination_facility',
          'needs_return',
          'has_prescription',
          'trip_frequency',
        ],
      },
    ),
    webhookTool(
      'demander_retour_hopital',
      'Transmet en priorite par SMS au responsable une demande de taxi retour d un patient apres son rendez-vous medical.',
      {
        type: 'object',
        properties: {
          patient_name: { type: 'string', description: 'Nom et prenom du patient.' },
          callback_phone: { type: 'string', description: 'Numero de rappel du patient si communique.' },
          facility_name: { type: 'string', description: 'Nom de l hopital ou etablissement ou se trouve le patient.' },
          meeting_point: { type: 'string', description: 'Entree, hall ou point de rendez-vous precis.' },
          ready_now: { type: 'boolean', description: 'true si le patient est pret a partir maintenant, sinon false.' },
        },
        required: ['patient_name', 'facility_name', 'meeting_point', 'ready_now'],
      },
    ),
    webhookTool(
      'signaler_retard_chauffeur',
      'Signale en urgence par SMS au responsable un chauffeur en retard afin de verifier immediatement la situation.',
      {
        type: 'object',
        properties: {
          patient_name: { type: 'string', description: 'Nom et prenom du patient.' },
          callback_phone: { type: 'string', description: 'Numero de rappel du patient si communique.' },
          pickup_address: { type: 'string', description: 'Adresse de prise en charge.' },
          scheduled_time: { type: 'string', description: 'Heure de prise en charge prevue.' },
          appointment_at_risk: {
            type: 'boolean',
            description: 'true si le patient risque de manquer son rendez-vous medical.',
          },
          notes: { type: 'string', description: 'Precision utile courte (sans donnee sensible).' },
        },
        required: ['patient_name', 'pickup_address', 'scheduled_time'],
      },
    ),
    webhookTool(
      'modifier_ou_annuler_transport',
      'Transmet par SMS au responsable une demande de modification ou d annulation d un transport existant.',
      {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['modification', 'annulation'],
            description: 'Type de demande: modification ou annulation.',
          },
          patient_name: { type: 'string', description: 'Nom et prenom du patient.' },
          callback_phone: { type: 'string', description: 'Numero de rappel du patient si communique.' },
          original_trip_details: {
            type: 'string',
            description: 'Date, heure et trajet initial concernes par la demande.',
          },
          requested_change: {
            type: 'string',
            description: 'Nouvelles informations souhaitees en cas de modification.',
          },
        },
        required: ['action', 'patient_name', 'original_trip_details'],
      },
    ),
    webhookTool(
      'demander_rappel_responsable',
      'Transmet par SMS au responsable une demande de rappel (demande d un humain, tarif, reclamation, trajet eloigne, dossier complexe ou absence de prescription).',
      {
        type: 'object',
        properties: {
          patient_name: { type: 'string', description: 'Nom et prenom de l appelant si communique.' },
          callback_phone: { type: 'string', description: 'Numero de telephone a rappeler.' },
          urgency: {
            type: 'string',
            enum: ['haute', 'normale'],
            description: 'haute pour situation urgente/transfert indisponible/retard, normale sinon.',
          },
          reason: {
            type: 'string',
            enum: [
              'transfert_indisponible',
              'transfert_echoue',
              'tarif',
              'reclamation',
              'trajet_eloigne',
              'dossier_complexe',
              'sans_pmt',
              'autre',
            ],
            description: 'Motif principal du rappel.',
          },
          summary: { type: 'string', description: 'Resume bref de la demande sans donnee medicale sensible.' },
        },
        required: ['callback_phone', 'urgency', 'reason', 'summary'],
      },
    ),
    {
      type: 'hangup',
      hangup: {
        description: 'Termine proprement l appel une fois les salutations finales prononcees.',
      },
    },
  ];

  if (opts.transfer) {
    tools.push({
      type: 'transfer',
      transfer: {
        from: opts.transfer.from,
        targets: [
          {
            name: opts.transfer.targetName,
            to: opts.transfer.to,
          },
        ],
      },
    });
  }

  return tools;
}
