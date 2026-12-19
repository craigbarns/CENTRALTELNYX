import { redactSensitiveText } from '../privacy.js';
import type { ValidatedToolPayload } from '../tools/schemas.js';

export interface DispatchEmail {
  subject: string;
  textContent: string;
}

const reasons = {
  transfert_indisponible: 'Responsable demandé',
  transfert_echoue: 'Transfert sans réponse',
  tarif: 'Tarif',
  reclamation: 'Réclamation',
  trajet_eloigne: 'Trajet éloigné',
  dossier_complexe: 'Dossier complexe',
  sans_pmt: 'Sans prescription',
  autre: 'Autre demande',
};

function clean(value: string): string {
  return redactSensitiveText(value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()).text;
}

export function formatDispatchEmail(
  data: ValidatedToolPayload,
  callerPhone: string | undefined,
  now: Date,
): DispatchEmail {
  const date = new Intl.DateTimeFormat('fr-FR', {
    timeZone: 'Europe/Paris', dateStyle: 'short', timeStyle: 'short',
  }).format(now);
  const lines = [
    `Demande reçue par Sophie le ${date} (heure de Paris)`,
    '',
    `Nom — ${clean(data.payload.patient_name || 'Non communiqué')}`,
    `Téléphone — ${clean(data.payload.callback_phone || callerPhone || 'Non communiqué')}`,
    '',
  ];
  function add(label: string, value?: string) {
    if (value) lines.push(`${label} — ${clean(value)}`);
  }
  function finish(title: string): DispatchEmail {
    // Keep names, locations and other caller-supplied values out of the subject.
    return { subject: `[Central Taxi] ${title}`, textContent: lines.join('\n') };
  }
  switch (data.tool) {
    case 'enregistrer_reservation': {
      const d = data.payload;
      add('Date du trajet', d.transport_date);
      add('Rendez-vous', d.appointment_time);
      add('Départ souhaité', d.pickup_time || 'À déterminer par l’équipe');
      add('Prise en charge', d.pickup_address);
      add('Destination', d.destination_facility);
      add('Adresse de destination', d.destination_address);
      add('Retour', { oui: 'Oui', non: 'Non', a_confirmer: 'À confirmer' }[d.needs_return]);
      add('Prescription', { oui: 'Oui', non: 'Non', en_cours: 'En cours' }[d.has_prescription]);
      add('Fréquence', d.trip_frequency === 'regulier' ? 'Régulier' : 'Ponctuel');
      add('Planning', d.recurring_schedule);
      add('Assistance', d.assistance_needs);
      lines.push('', 'Merci de rappeler la personne pour confirmer le transport.');
      return finish('Nouvelle demande de réservation à confirmer');
    }
    case 'demander_retour_hopital':
      add('Établissement', data.payload.facility_name);
      add('Point de rencontre', data.payload.meeting_point);
      add('Prêt à partir', data.payload.ready_now ? 'Oui' : 'Non');
      return finish('Urgent — Retour demandé');
    case 'signaler_retard_chauffeur':
      add('Prise en charge', data.payload.pickup_address);
      add('Heure prévue', data.payload.scheduled_time);
      if (data.payload.appointment_at_risk !== undefined) {
        add('Rendez-vous compromis', data.payload.appointment_at_risk ? 'Oui' : 'Non');
      }
      add('Précisions', data.payload.notes);
      return finish('Urgent — Chauffeur en retard');
    case 'modifier_ou_annuler_transport':
      add('Trajet initial', data.payload.original_trip_details);
      add('Changement demandé', data.payload.requested_change);
      return finish(data.payload.action === 'annulation' ? 'Annulation demandée' : 'Modification demandée');
    case 'demander_rappel_responsable':
      add('Motif', reasons[data.payload.reason]);
      add('Demande', data.payload.summary);
      return finish(data.payload.urgency === 'haute' ? 'Urgent — Rappel demandé' : 'Rappel demandé');
  }
}
