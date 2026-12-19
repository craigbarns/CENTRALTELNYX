import { describe, it, expect } from 'vitest';
import {
  normalizeGsm7,
  truncateSms,
  formatReservationSms,
  formatHospitalReturnSms,
  formatLateDriverSms,
  formatModifyCancelSms,
  formatCallbackSms,
} from '../src/sms/formatter.js';
import { REDACTION_TOKEN } from '../src/privacy.js';

const GSM7_ALLOWED_ASCII = /^[\n\r\x20-\x7E]*$/;

describe('normalizeGsm7 & truncateSms', () => {
  it('transliterates French accents, ligatures, and typographic punctuation to pure GSM-7 ASCII', () => {
    const out = normalizeGsm7('Hôpital de la Timone — « œil » d’été 10€');
    expect(out).toBe('Hopital de la Timone - " oeil " d\'ete 10 EUR');
    expect(GSM7_ALLOWED_ASCII.test(out)).toBe(true);
  });

  it('truncates long messages to <= 450 chars while keeping lines 1 and 2 intact', () => {
    const header = '[NOUVELLE RESA] Central Taxi';
    const patient = 'Patient: Mme Dupont Marie (06 12 34 56 78)';
    const huge = `${header}\n${patient}\nDepart: ${'A'.repeat(300)}\nNotes: ${'B'.repeat(400)}`;
    const out = truncateSms(huge, 450);
    expect(out.length).toBeLessThanOrEqual(450);
    expect(out.startsWith(`${header}\n${patient}`)).toBe(true);
    expect(out.endsWith('...')).toBe(true);
  });

  it('enforces GSM-7 septet ceiling <= 450 (counting extended chars like [ ] | as 2 septets)', () => {
    const gsm7Septets = (s: string) => s.length + (s.match(/[\^{}\\\[~\]|]/g)?.length ?? 0);
    const sms = formatReservationSms({
      patient_name: 'Mme Dupont Marie',
      callback_phone: '06 12 34 56 78',
      transport_date: '22/12/2026',
      appointment_time: '10h30',
      pickup_address: '12 rue [Batiment A] | Escalier B | ' + 'Marseille '.repeat(25),
      destination_facility: 'Institut Paoli-Calmettes [Service Oncologie]',
      needs_return: 'oui',
      has_prescription: 'oui',
      trip_frequency: 'regulier',
      recurring_schedule: 'Lundi [8h] | Mercredi [10h] | Vendredi [14h] '.repeat(6),
      assistance_needs: 'Fauteuil [pliant] | accompagnant | ' + 'precisions '.repeat(20),
    });

    expect(gsm7Septets(sms)).toBeLessThanOrEqual(450);
    expect(sms).toContain('[NOUVELLE RESA] Central Taxi');
    expect(sms).toContain('06 12 34 56 78');
  });
});

describe('format*Sms', () => {
  it('formats reservation SMS with header, schedule, addresses, return/PMT flags, and redacts embedded NIR', () => {
    const sms = formatReservationSms({
      patient_name: 'Mme Dupont Marie',
      callback_phone: '06 12 34 56 78',
      transport_date: '22/12/2026',
      appointment_time: '10h30',
      pickup_address: '12 rue de la République, 13002 Marseille',
      destination_facility: 'Institut Paoli-Calmettes',
      needs_return: 'oui',
      has_prescription: 'oui',
      trip_frequency: 'ponctuel',
      assistance_needs: 'Fauteuil pliant, secu 1 85 05 13 055 123 45',
    });

    expect(sms).toContain('[NOUVELLE RESA] Central Taxi');
    expect(sms).toContain('Mme Dupont Marie (06 12 34 56 78)');
    expect(sms).toContain('Depart: A determiner');
    expect(sms).toContain('Institut Paoli-Calmettes');
    expect(sms).toContain(REDACTION_TOKEN);
    expect(sms).not.toContain('1 85 05 13 055 123 45');
    expect(GSM7_ALLOWED_ASCII.test(sms)).toBe(true);
    expect(sms.length).toBeLessThanOrEqual(450);
  });

  it('formats hospital return SMS with fallback to callerPhone or Non renseigne', () => {
    const smsWithCaller = formatHospitalReturnSms(
      {
        patient_name: 'M. Martin Paul',
        facility_name: 'Hôpital de la Timone',
        meeting_point: 'Entrée principale',
        ready_now: true,
      },
      '+33698765432',
    );
    expect(smsWithCaller).toContain('[URGENT RETOUR HOPITAL] Central Taxi');
    expect(smsWithCaller).toContain('M. Martin Paul (+33698765432)');
    expect(smsWithCaller).toContain('Pret: Oui');

    const smsNoPhone = formatHospitalReturnSms({
      patient_name: 'M. Martin Paul',
      facility_name: 'Hôpital Nord',
      meeting_point: 'Hall B',
      ready_now: false,
    });
    expect(smsNoPhone).toContain('(Non renseigne)');
    expect(smsNoPhone).toContain('Pret: Non');
  });

  it('formats late driver SMS with urgent header', () => {
    const sms = formatLateDriverSms(
      {
        patient_name: 'Mme Moreau Anne',
        pickup_address: '45 bd Michelet, 13008 Marseille',
        scheduled_time: '09h00',
        appointment_at_risk: true,
      },
      '0611223344',
    );
    expect(sms).toContain('[URGENT RETARD CHAUFFEUR] Central Taxi');
    expect(sms).toContain('0611223344');
    expect(sms).toContain('RDV menace: Oui');
  });

  it('formats modification and cancellation SMS distinctly', () => {
    const mod = formatModifyCancelSms({
      action: 'modification',
      patient_name: 'M. Blanc Luc',
      callback_phone: '0655443322',
      original_trip_details: '23/12 14h00 Hôpital Nord',
      requested_change: 'Décaler à 15h00',
    });
    expect(mod).toContain('[MODIFICATION] Central Taxi');
    expect(mod).toContain('Decaler a 15h00');

    const cancel = formatModifyCancelSms({
      action: 'annulation',
      patient_name: 'M. Blanc Luc',
      original_trip_details: '23/12 14h00 Hôpital Nord',
    });
    expect(cancel).toContain('[ANNULATION] Central Taxi');
  });

  it('formats callback SMS with urgency header and redacts NIR in summary', () => {
    const urgent = formatCallbackSms({
      patient_name: 'Mme Rossi Claire',
      callback_phone: '0677889900',
      urgency: 'haute',
      reason: 'tarif',
      summary: 'Demande de devis Aix-Marseille, NIR 2850513055123',
    });
    expect(urgent).toContain('[RAPPEL URGENT] Central Taxi');
    expect(urgent).toContain(REDACTION_TOKEN);
    expect(urgent).not.toContain('2850513055123');

    const normal = formatCallbackSms({
      callback_phone: '0677889900',
      urgency: 'normale',
      reason: 'sans_pmt',
      summary: 'Souhaite etre rappelee pour renseignements',
    });
    expect(normal).toContain('[RAPPEL] Central Taxi');
    expect(normal).not.toContain('[RAPPEL URGENT]');
  });
});
