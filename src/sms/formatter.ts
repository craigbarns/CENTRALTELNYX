import { redactSensitiveText } from '../privacy.js';

export interface ReservationSmsInput {
  patient_name: string;
  callback_phone: string;
  transport_date: string;
  appointment_time: string;
  pickup_time?: string;
  pickup_address: string;
  destination_facility: string;
  destination_address?: string;
  needs_return: 'oui' | 'non' | 'a_confirmer';
  has_prescription: 'oui' | 'non' | 'en_cours';
  trip_frequency: 'ponctuel' | 'regulier';
  recurring_schedule?: string;
  assistance_needs?: string;
}

export interface HospitalReturnSmsInput {
  patient_name: string;
  callback_phone?: string;
  facility_name: string;
  meeting_point: string;
  ready_now: boolean;
}

export interface LateDriverSmsInput {
  patient_name: string;
  callback_phone?: string;
  pickup_address: string;
  scheduled_time: string;
  appointment_at_risk?: boolean;
  notes?: string;
}

export interface ModifyCancelSmsInput {
  action: 'modification' | 'annulation';
  patient_name: string;
  callback_phone?: string;
  original_trip_details: string;
  requested_change?: string;
}

export interface CallbackSmsInput {
  patient_name?: string;
  callback_phone: string;
  urgency: 'haute' | 'normale';
  reason:
    | 'transfert_indisponible'
    | 'transfert_echoue'
    | 'tarif'
    | 'reclamation'
    | 'trajet_eloigne'
    | 'dossier_complexe'
    | 'sans_pmt'
    | 'autre';
  summary: string;
}

export interface FormattedSms {
  text: string;
  redactedCount: number;
}

const DEFAULT_MAX_SMS_LENGTH = 450;

const REASON_LABELS: Record<CallbackSmsInput['reason'], string> = {
  transfert_indisponible: 'Responsable demande',
  transfert_echoue: 'Transfert sans reponse',
  tarif: 'Demande de tarif',
  reclamation: 'Reclamation',
  trajet_eloigne: 'Trajet eloigne',
  dossier_complexe: 'Dossier complexe',
  sans_pmt: 'Sans prescription (PMT)',
  autre: 'Autre demande',
};

export function normalizeGsm7(input: string): string {
  return input
    .replace(/\r\n/g, '\n')
    .replace(/[œŒ]/g, (m) => (m === 'Œ' ? 'OE' : 'oe'))
    .replace(/[æÆ]/g, (m) => (m === 'Æ' ? 'AE' : 'ae'))
    .replace(/[’‘`´]/g, "'")
    .replace(/[«»“”]/g, '"')
    .replace(/[—–]/g, '-')
    .replace(/…/g, '...')
    .replace(/€/g, ' EUR')
    .replace(/\u00A0/g, ' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\n\x20-\x7E]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

const GSM7_EXTENDED_CHAR_REGEX = /[\^{}\\\[~\]|]/;

export function gsm7Length(text: string): number {
  let septets = 0;
  for (const ch of text) {
    septets += GSM7_EXTENDED_CHAR_REGEX.test(ch) ? 2 : 1;
  }
  return septets;
}

export function truncateSms(text: string, maxLength: number = DEFAULT_MAX_SMS_LENGTH): string {
  if (gsm7Length(text) <= maxLength) return text;
  const suffix = '...';
  if (maxLength <= suffix.length) return suffix.slice(0, maxLength);

  const budget = maxLength - suffix.length;
  let used = 0;
  let cutIndex = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const cost = GSM7_EXTENDED_CHAR_REGEX.test(ch) ? 2 : 1;
    if (used + cost > budget) break;
    used += cost;
    cutIndex = i + 1;
  }
  return `${text.slice(0, cutIndex).trimEnd()}${suffix}`;
}

function cleanField(val: string | undefined): { value: string; redactedCount: number } {
  if (!val) return { value: '', redactedCount: 0 };
  const { text, redactedCount } = redactSensitiveText(val);
  const normalized = normalizeGsm7(text).replace(/\n+/g, ' ');
  return { value: normalized, redactedCount };
}

function resolvePhone(explicit?: string, callerPhone?: string): string {
  const first = cleanField(explicit).value;
  if (first) return first;
  const fallback = cleanField(callerPhone).value;
  if (fallback) return fallback;
  return 'Non renseigne';
}

function finalizeLines(lines: string[], maxLength: number = DEFAULT_MAX_SMS_LENGTH): string {
  const joined = lines.filter((line) => line.trim().length > 0).join('\n');
  return truncateSms(normalizeGsm7(joined), maxLength);
}

function yesNoLabel(value: 'oui' | 'non' | 'a_confirmer' | 'en_cours'): string {
  if (value === 'oui') return 'Oui';
  if (value === 'non') return 'Non';
  if (value === 'a_confirmer') return 'A confirmer';
  return 'En cours';
}

export function formatReservationSms(
  data: ReservationSmsInput,
  callerPhone?: string,
): string {
  const name = cleanField(data.patient_name).value;
  const phone = resolvePhone(data.callback_phone, callerPhone);
  const date = cleanField(data.transport_date).value;
  const rdv = cleanField(data.appointment_time).value;
  const departTime = cleanField(data.pickup_time).value || 'A determiner';
  const pickupAddr = cleanField(data.pickup_address).value;
  const destFacility = cleanField(data.destination_facility).value;
  const destAddr = cleanField(data.destination_address).value;
  const freq = data.trip_frequency === 'regulier' ? 'Regulier' : 'Ponctuel';
  const recurring = cleanField(data.recurring_schedule).value;
  const assistance = cleanField(data.assistance_needs).value;

  const lines = [
    '[NOUVELLE RESA] Central Taxi',
    `Patient: ${name} (${phone})`,
    `Date: ${date} | RDV: ${rdv} | Depart: ${departTime}`,
    `Depart: ${pickupAddr}`,
    destAddr ? `Dest: ${destFacility} (${destAddr})` : `Dest: ${destFacility}`,
    `Retour: ${yesNoLabel(data.needs_return)} | PMT: ${yesNoLabel(data.has_prescription)} | Freq: ${freq}`,
  ];
  if (recurring) lines.push(`Planning: ${recurring}`);
  if (assistance) lines.push(`Assistance: ${assistance}`);

  return finalizeLines(lines);
}

export function formatHospitalReturnSms(
  data: HospitalReturnSmsInput,
  callerPhone?: string,
): string {
  const name = cleanField(data.patient_name).value;
  const phone = resolvePhone(data.callback_phone, callerPhone);
  const facility = cleanField(data.facility_name).value;
  const meetingPoint = cleanField(data.meeting_point).value;

  return finalizeLines([
    '[URGENT RETOUR HOPITAL] Central Taxi',
    `Patient: ${name} (${phone})`,
    `Lieu: ${facility} - ${meetingPoint}`,
    `Pret: ${data.ready_now ? 'Oui' : 'Non'}`,
  ]);
}

export function formatLateDriverSms(
  data: LateDriverSmsInput,
  callerPhone?: string,
): string {
  const name = cleanField(data.patient_name).value;
  const phone = resolvePhone(data.callback_phone, callerPhone);
  const pickupAddr = cleanField(data.pickup_address).value;
  const scheduled = cleanField(data.scheduled_time).value;
  const notes = cleanField(data.notes).value;

  const riskPart =
    data.appointment_at_risk === undefined
      ? ''
      : ` | RDV menace: ${data.appointment_at_risk ? 'Oui' : 'Non'}`;

  const lines = [
    '[URGENT RETARD CHAUFFEUR] Central Taxi',
    `Patient: ${name} (${phone})`,
    `Prise en charge: ${pickupAddr}`,
    `Heure prevue: ${scheduled}${riskPart}`,
  ];
  if (notes) lines.push(`Note: ${notes}`);

  return finalizeLines(lines);
}

export function formatModifyCancelSms(
  data: ModifyCancelSmsInput,
  callerPhone?: string,
): string {
  const header =
    data.action === 'annulation'
      ? '[ANNULATION] Central Taxi'
      : '[MODIFICATION] Central Taxi';
  const name = cleanField(data.patient_name).value;
  const phone = resolvePhone(data.callback_phone, callerPhone);
  const original = cleanField(data.original_trip_details).value;
  const change = cleanField(data.requested_change).value;

  const lines = [
    header,
    `Patient: ${name} (${phone})`,
    `Trajet: ${original}`,
  ];
  if (change) lines.push(`Demande: ${change}`);

  return finalizeLines(lines);
}

export function formatCallbackSms(
  data: CallbackSmsInput,
  callerPhone?: string,
): string {
  const header =
    data.urgency === 'haute'
      ? '[RAPPEL URGENT] Central Taxi'
      : '[RAPPEL] Central Taxi';
  const name = cleanField(data.patient_name).value || 'Patient';
  const phone = resolvePhone(data.callback_phone, callerPhone);
  const reasonLabel = REASON_LABELS[data.reason];
  const summary = cleanField(data.summary).value;

  return finalizeLines([
    header,
    `Contact: ${name} (${phone})`,
    `Motif: ${reasonLabel}`,
    `Resume: ${summary}`,
  ]);
}
