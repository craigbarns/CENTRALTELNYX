# Sophie — Réceptionniste Virtuelle Central Taxi (Telnyx + Railway)

Réceptionniste téléphonique francophone pour **Central Taxi** (`www.central-taxi.fr`, Saint-Menet, Marseille 11e). Vapi et Telnyx AI Assistants partagent le même service de traitement des demandes sur Railway.

## Sophie sur Vapi

Le script `npm run setup:vapi` assemble le texte métier de `prompts/sophie-system-prompt.md` et les consignes propres à Vapi de `prompts/vapi-addendum.md`. Il met à jour l'assistante, ses outils et la connexion à Railway. Il peut aussi provisionner un numéro si aucun n'est associé. Un déploiement Railway seul ne modifie pas les réglages vocaux.

- Sophie demande l'accord de l'appelant pour réutiliser son numéro. Si la personne dicte un autre numéro, Sophie en vérifie les deux derniers chiffres séparément du résumé du trajet.
- Une relance intervient après 12 secondes de silence. La limite de silence est de 40 secondes.
- Pour réserver, Sophie doit renseigner `confirmation_trajet` avec `trajet_confirme`. Le serveur vérifie la dernière question et la réponse dans les messages reçus, sans les conserver. Un accord sur le téléphone seul entraîne une demande de confirmation du trajet. Si l'échange est absent, la réservation est bloquée et Sophie propose un rappel.
- `POST /webhooks/vapi` reçoit les cinq outils avec authentification par `X-Vapi-Secret`. Une demande de réservation ou de rappel exige un numéro complet.
- Le numéro gratuit Vapi sert à recevoir des appels. Les [appels sortants internationaux](https://docs.vapi.ai/calls/outbound-calling) nécessitent un numéro importé compatible.

Pour tester sans contacter le responsable, exécuter `npm test`. La suite simule les services d’envoi et vérifie les numéros incomplets, les doublons dans une même requête et les refus du fournisseur.

## Notifications par e-mail

Avec `DISPATCH_CHANNEL=email`, les réservations, retours, retards, modifications, annulations et demandes de rappel sont adressés à **contact@central-taxi.fr**. Le destinataire est fixé côté serveur. Les données de l’appelant restent dans le corps du message. Les urgences sont signalées dans l’objet. Aucun SMS de secours n’est envoyé.

1. Renseigner `BREVO_API_KEY` et `EMAIL_FROM` dans les variables du service Railway. Utiliser une adresse [vérifiée dans Brevo](https://app.brevo.com/senders).
2. Si le filtrage IP est actif, vérifier l’IP sortante du service et [autoriser cette IP dans Brevo](https://app.brevo.com/security/authorised_ips). Une IP dynamique peut changer après un déploiement.
3. En local, garder `DRY_RUN_EMAIL=true`. Ce mode ne contacte pas Brevo et renvoie `EMAIL_DRY_RUN`. En production, définir `DRY_RUN_EMAIL=false`. Vérifier `dispatch_channel` et `dry_run_email` sur `GET /health`. Cette route ne teste pas la livraison.

Sophie peut annoncer la transmission dès que Brevo renvoie un identifiant de message. Le responsable doit encore confirmer le trajet. En cas d’échec ou de délai dépassé, le serveur renvoie `EMAIL_DELIVERY_FAILED` et ne réessaie pas automatiquement pour éviter les doublons.

## Architecture

- **Telnyx AI Assistant (`Sophie - Central Taxi`)** :
  - Prompt système métier exact (`prompts/sophie-system-prompt.md`) + addendum technique outils (`prompts/tool-addendum.md`).
  - Accueil exact : *« Bonjour, Central Taxi, Sophie, votre assistante virtuelle. Comment puis-je vous aider ? »*
  - Voix française naturelle : `Telnyx.Ultra` (`Lise - Service Concierge`, modifiable via `TELNYX_VOICE_ID`).
  - Transcription STT : Deepgram `nova-3` en français (`fr`), seuil de fin de parole tolérant pour les patients âgés.
  - RGPD strict par défaut : `data_retention: false`, enregistrement audio désactivé.
- **Webhook Railway (Node.js / TypeScript / Express 5)** :
  - `GET /health` : vérification d'état Railway.
  - `POST /webhooks/telnyx/init` (signé Ed25519 Telnyx) : injecte la date/heure exacte `Europe/Paris`, le numéro appelant et `transfer_available`.
  - `POST /webhooks/tools/:toolName` (protégé par `X-Webhook-Secret`) : 5 outils synchrones (`enregistrer_reservation`, `demander_retour_hopital`, `signaler_retard_chauffeur`, `modifier_ou_annuler_transport`, `demander_rappel_responsable`).
  - Masquage des numéros de sécurité sociale, IBAN et numéros de cartes détectés. Les journaux du webhook ne contiennent ni le texte du message ni les coordonnées du patient.
  - Garde-fou anti-boucle : le transfert d'appel natif vers `+33638518137` est désactivé par défaut (puisque votre `06 38 51 81 37` renvoie vers Sophie quand vous êtes indisponible).

## Commandes locales

```bash
npm install
npm test          # Suite Vitest (config, RGPD, SMS GSM-7, schemas, auth Ed25519, serveur)
npm run typecheck # Verification TypeScript stricte
npm run build     # Compilation dist/
npm run setup:telnyx   # Provisionne/met a jour Messaging Profile FR + Assistant Sophie sur Telnyx
npm run setup:vapi     # Provisionne/met a jour Assistant Sophie + numero dedie gratuit sur Vapi
npm run test:sms       # Dry-run local (ajouter -- --live pour un vrai SMS test)
npm run attach:number -- +33XXXXXXXXX  # Rattache n'importe quel numero Telnyx a Sophie
```

## Ancien mode SMS

Le canal SMS reste disponible pour les anciennes installations où `DISPATCH_CHANNEL` est absent. Pour le sélectionner explicitement avec Brevo, utiliser les paramètres suivants.
- `DISPATCH_CHANNEL=sms`
- `DISPATCH_PHONE_NUMBER` au format international
- `DRY_RUN_SMS=true` pour simuler l’envoi
- `SMS_PROVIDER=brevo`
- `BREVO_API_KEY=<votre clé API Brevo>`
- `TELNYX_SMS_FROM=CentralTaxi`

## Tester Sophie immédiatement

1. **Test vocal dans le navigateur (sans numéro de téléphone)** :
   - Ouvrez le **Telnyx Mission Control Portal** → **AI Assistants** → **Sophie - Central Taxi** → bouton **Test**.
2. **Test par renvoi d'appel depuis le `06 38 51 81 37`** :
   - Achetez un numéro de test (ex. un numéro rapide sur Telnyx pour tester tout de suite, ou un numéro français `+33 9 74` à 1 $/mois sur Telnyx après dépôt SIRET/justificatif d'adresse).
   - Lancez :
     ```bash
     npm run attach:number -- +XXXXXXXXXXX
     ```
   - Sur votre mobile `06 38 51 81 37`, activez le renvoi conditionnel vers ce numéro :
     - Si vous ne répondez pas : `**61*<numero>#` puis touche Appel
     - Si la ligne est occupée : `**67*<numero>#` puis touche Appel
     - Si le téléphone est éteint / hors réseau : `**62*<numero>#` puis touche Appel
     - Pour désactiver tous les renvois : `##002#` puis touche Appel

## Sécurité

- Ne commitez jamais `.env`. Toutes les clés vivent uniquement dans les variables d'environnement Railway et votre `.env` local (ignoré par Git).
- Pensez à régénérer votre clé API Telnyx dans Mission Control si elle a été partagée dans un historique de discussion, puis mettez à jour `TELNYX_API_KEY` dans Railway.
