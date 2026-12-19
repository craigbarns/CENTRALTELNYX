import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { formatCallbackSms } from '../src/sms/formatter.js';
import { dispatchSms } from '../src/sms/dispatch.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const ENV_PATH = path.join(ROOT, '.env');
if (fs.existsSync(ENV_PATH) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(ENV_PATH);
}

async function main(): Promise<void> {
  const isLive = process.argv.includes('--live');
  const config = loadConfig({
    ...process.env,
    DRY_RUN_SMS: isLive ? 'false' : 'true',
  });

  const sampleSms = formatCallbackSms({
    patient_name: 'Test Central Taxi',
    callback_phone: '06 00 00 00 00',
    urgency: 'normale',
    reason: 'autre',
    summary: 'Test technique receptionniste Sophie Telnyx',
  });

  console.log(`Mode: ${isLive ? 'LIVE (envoie un vrai SMS)' : 'DRY-RUN (aucun SMS envoye)'}`);
  console.log(`Fournisseur SMS: ${config.smsProvider}`);
  console.log(`Destinataire verrouille: ${config.dispatchPhoneNumber}`);
  console.log(`Expediteur: ${config.telnyxSmsFrom}`);
  console.log(`Longueur GSM-7: ${sampleSms.length} caracteres\n---\n${sampleSms}\n---`);

  const result = await dispatchSms(sampleSms, config);
  console.log('Resultat:', JSON.stringify(result, null, 2));
  if (!result.ok) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
