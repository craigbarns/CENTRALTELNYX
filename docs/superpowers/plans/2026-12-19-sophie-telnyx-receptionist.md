# Sophie — Central Taxi Telnyx Receptionist Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build, test, and deploy Sophie, Central Taxi's French-speaking Telnyx AI Voice Receptionist backed by a hardened Node.js/TypeScript webhook service on Railway that dispatches structured GSM-7 SMS alerts to `+33638518137`.

**Architecture:** Telnyx AI Assistants hosts Sophie's voice conversation (verbatim prompt + technical tool addendum, French TTS `Lise - Service Concierge`, Deepgram `nova-3` FR STT, strict RGPD `data_retention: false`). A stateless Express/TypeScript service on Railway authenticates Telnyx dynamic-init/event webhooks via Ed25519 and 5 synchronous tool webhooks via `X-Webhook-Secret`, redacts NIR/IBAN/payment-card patterns, formats concise GSM-7 SMS messages, locks the recipient to `+33638518137`, and returns `{ ok: true | false }` only after real Telnyx Messaging API confirmation.

**Tech Stack:** Node.js 22+, TypeScript (strict, ESM), Express 5, Zod, Vitest, Supertest, tsx, Telnyx REST API v2, Railway.

**Spec:** [2026-12-19-sophie-telnyx-receptionist-design.md](file:///Users/gregorybaranes/Documents/CENTRAL%20TAXI%20TELNYX/docs/superpowers/specs/2026-12-19-sophie-telnyx-receptionist-design.md)

## Global Constraints

- Workspace root: `/Users/gregorybaranes/Documents/CENTRAL TAXI TELNYX` (git repo with `.env` strictly ignored; zero secrets committed or logged).
- Locked SMS recipient: `DISPATCH_PHONE_NUMBER` (`+33638518137` by default); LLM tool inputs must never control the SMS destination.
- Anti-loop invariant: startup and provisioning MUST fail fast if `TRANSFER_PHONE_NUMBER` equals `DISPATCH_PHONE_NUMBER` (normalized E.164). Native `transfer` is disabled by default (`transfer_available: "non"`).
- Strict confirmation rule: tool webhooks return `ok: true` ONLY after real Telnyx API acceptance (or explicit `DRY_RUN_SMS=true` in test mode); failures return HTTP 200 `{ ok: false, error_code, instruction_pour_sophie }`.
- Zero patient PII stored at rest or written to stdout/Railway logs; Telnyx `privacy_settings.data_retention` and call recording disabled by default.
- Timezone strictly `Europe/Paris`; SMS sender `CentralTaxi` (11 ASCII chars, GSM-7 normalized body ≤ 450 chars); Telnyx Messaging HTTP timeout 8s with max 1 retry on network/5xx only.
- Verbatim system prompt from Spec Appendix A preserved unmodified in `prompts/sophie-system-prompt.md`.

## Review Focus

1. **French phone numbers vs NIR redaction**: `06 12 34 56 78` / `+33612345678` must survive redaction intact while 13/15-digit French NIRs (spaced or compact) are replaced with `[DONNEE SENSIBLE MASQUEE]`; missing optional `callback_phone` falls back cleanly to caller ID or `Non renseigne`. *(Pinned in Task 2)*
2. **LLM tool payload quirks**: `null` optional fields, string booleans (`"oui"`/`"non"`/`"true"`), extra keys, and whitespace-only required strings must be handled gracefully or rejected cleanly with an honest `ok: false` response. *(Pinned in Task 3 & Task 5)*
3. **Telnyx Messaging failure modes during live voice calls**: 8s timeout, single retry on 5xx/network error, zero retry on 4xx (e.g. Level 2 sender rejection), and HTTP 200 `{ ok: false }` to Sophie so she never hallucinates confirmation or hangs the call. *(Pinned in Task 4 & Task 5)*
4. **Ed25519 raw-body fidelity & replay window**: verification must run over the exact unparsed byte body (preserving arbitrary whitespace) and reject timestamps skewed by more than 300 seconds. *(Pinned in Task 4 & Task 5)*
5. **GSM-7 encoding & length ceiling on verbose French inputs**: accented French text, typographic quotes/ligatures (`’`, `«`, `»`, `œ`), and long recurring notes must transliterate to GSM-7 and stay ≤ 450 chars without dropping the priority tag or patient callback phone. *(Pinned in Task 2)*

---

## File Map

| File | Responsibility |
|---|---|
| `.gitignore`, `.env.example`, `package.json`, `tsconfig.json`, `vitest.config.ts`, `railway.json` | Project scaffolding, strict TS/ESM build, test runner, Railway runtime config |
| `src/config.ts` | Zod env parsing, E.164 normalization, anti-loop invariant (`TRANSFER_PHONE_NUMBER !== DISPATCH_PHONE_NUMBER`) |
| `src/privacy.ts` | NIR / IBAN / Luhn payment card redaction + strict non-PII JSON logger |
| `src/sms/formatter.ts` | GSM-7 transliteration, 450-char truncation preserving header/phone, 5 SMS templates |
| `src/tools/schemas.ts` | Zod schemas for all 5 tools + Telnyx JSON Schema tool definitions builder |
| `src/auth.ts` | Constant-time `X-Webhook-Secret` check + Telnyx Ed25519 signature verifier |
| `src/sms/telnyx-client.ts` | Telnyx `/v2/messages` client (8s timeout, 1 retry on 5xx/network, dry-run mode) |
| `src/time.ts` | `Europe/Paris` French date/time context formatter for dynamic init |
| `src/server.ts`, `src/index.ts` | Express 5 app factory (`GET /health`, `/webhooks/telnyx/init`, `/webhooks/tools/:toolName`, `/webhooks/telnyx/events`) + entrypoint |
| `prompts/sophie-system-prompt.md`, `prompts/tool-addendum.md` | Verbatim prompt (Spec Appendix A) + concise tool/transfer/emergency addendum |
| `src/telnyx/assistant-config.ts` | Builds complete `POST/PATCH /v2/ai/assistants` payload from prompts + config |
| `scripts/setup-telnyx.ts` | Idempotent provisioning of Messaging Profile (FR), public key fetch, Outbound Voice Profile FR whitelist (if transfer enabled), and Sophie AI Assistant |
| `scripts/attach-number.ts` | Attaches any purchased Telnyx E.164 number to Sophie's TeXML/AI connection |
| `scripts/test-sms.ts` | Guarded smoke test (dry-run by default; `--live` sends real SMS to `+33638518137`) |
| `README.md` | Setup, Railway vars, Telnyx portal vocal test, and `06 38 51 81 37` call-forwarding guide |

---

### Task 1: Project Scaffolding & Configuration Loader (`src/config.ts`)

**Files:**
- Create: `.gitignore`, `.env.example`, `package.json`, `tsconfig.json`, `vitest.config.ts`, `railway.json`
- Create: `src/config.ts`
- Test: `tests/config.test.ts`

**Interfaces:**
- Consumes: `process.env`
- Produces:
  - `export interface AppConfig` (`port`, `telnyxApiKey`, `telnyxPublicKey`, `webhookSecret`, `dispatchPhoneNumber`, `telnyxMessagingProfileId`, `telnyxSmsFrom`, `transferPhoneNumber?`, `telnyxFromNumber?`, `transferAvailable: boolean`, `dryRunSms: boolean`, `telnyxAiModel`, `telnyxVoiceId`, `telnyxDataRetention: boolean`, `publicBaseUrl?`)
  - `export function normalizeE164(raw: string): string`
  - `export function loadConfig(env?: NodeJS.ProcessEnv): AppConfig`

- [ ] **Step 1: Initialize git repo & project configuration files**

Create `.gitignore` (ignoring `.env`, `.env.*`, `!.env.example`, `node_modules/`, `dist/`, `coverage/`, `.DS_Store`), `.env.example` (all env keys documented with safe placeholders), `package.json` (`"type": "module"`, deps: `express`, `zod`; devDeps: `typescript`, `@types/node`, `@types/express`, `tsx`, `vitest`, `supertest`, `@types/supertest`; scripts: `build`, `start`, `dev`, `test`, `typecheck`, `setup:telnyx`, `attach:number`, `test:sms`), `tsconfig.json`, `vitest.config.ts`, and `railway.json` (`healthcheckPath: "/health"`, `startCommand: "npm start"`). Run `git init` if `.git` does not exist and `npm install`.

- [ ] **Step 2: Write the failing test in `tests/config.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { loadConfig, normalizeE164 } from '../src/config.js';

const baseEnv = {
  PORT: '3000',
  TELNYX_API_KEY: 'KEY_TEST',
  TELNYX_PUBLIC_KEY: 'BASE64_PUBKEY',
  WEBHOOK_SECRET: 'super-secret-token-1234',
  DISPATCH_PHONE_NUMBER: '+33638518137',
  TELNYX_MESSAGING_PROFILE_ID: 'prof-123',
  TELNYX_SMS_FROM: 'CentralTaxi',
};

describe('loadConfig', () => {
  it('loads valid defaults with transfer disabled when no transfer number is set', () => {
    const cfg = loadConfig(baseEnv);
    expect(cfg.dispatchPhoneNumber).toBe('+33638518137');
    expect(cfg.telnyxSmsFrom).toBe('CentralTaxi');
    expect(cfg.transferAvailable).toBe(false);
    expect(cfg.telnyxDataRetention).toBe(false);
    expect(cfg.dryRunSms).toBe(false);
  });

  it('rejects TRANSFER_PHONE_NUMBER identical to DISPATCH_PHONE_NUMBER (anti-loop)', () => {
    expect(() =>
      loadConfig({
        ...baseEnv,
        TRANSFER_PHONE_NUMBER: '06 38 51 81 37',
        TELNYX_FROM_NUMBER: '+33974000001',
      }),
    ).toThrow(/loop|boucle|identique|distinct/i);
  });

  it('enables transfer only when distinct TRANSFER_PHONE_NUMBER and TELNYX_FROM_NUMBER are both set', () => {
    const cfg = loadConfig({
      ...baseEnv,
      TRANSFER_PHONE_NUMBER: '+33600000002',
      TELNYX_FROM_NUMBER: '+33974000001',
    });
    expect(cfg.transferAvailable).toBe(true);
    expect(cfg.transferPhoneNumber).toBe('+33600000002');
  });

  it('rejects alphanumeric sender longer than 11 chars or containing accents/spaces', () => {
    expect(() => loadConfig({ ...baseEnv, TELNYX_SMS_FROM: 'Central Taxi' })).toThrow();
    expect(() => loadConfig({ ...baseEnv, TELNYX_SMS_FROM: 'CentralTaxi13' })).toThrow();
  });

  it('normalizes French local 06 numbers to E.164', () => {
    expect(normalizeE164('06 38 51 81 37')).toBe('+33638518137');
    expect(normalizeE164('+33 6 38 51 81 37')).toBe('+33638518137');
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run tests/config.test.ts`
Expected: FAIL because `../src/config.js` does not exist.

- [ ] **Step 4: Implement `normalizeE164` and `loadConfig` in `src/config.ts`**

Validate env with Zod; normalize French 10-digit `0[1-9]...` numbers to `+33...` inside `normalizeE164`; allow `TELNYX_SMS_FROM` to be either valid E.164 (`^\+[1-9]\d{6,14}$`) or France-compliant alphanumeric sender (`^[A-Za-z0-9]{1,11}$` containing at least one letter); enforce `transferPhoneNumber !== dispatchPhoneNumber`; default `telnyxAiModel` to `'openai/gpt-4.1'`, `telnyxVoiceId` to `'Telnyx.Ultra.045b0ec6-3bed-4bc8-b797-b90a7bb5b445'`, `telnyxDataRetention` to `false`.

- [ ] **Step 5: Run test & typecheck to verify pass**

Run: `npx vitest run tests/config.test.ts && npm run typecheck`
Expected: PASS (5 tests passing, 0 TS errors).

- [ ] **Step 6: Commit**

```bash
git add .gitignore .env.example package.json package-lock.json tsconfig.json vitest.config.ts railway.json src/config.ts tests/config.test.ts docs/
git commit -m "chore: scaffold project and add validated config loader with anti-loop guard"
```

---

### Task 2: Privacy Redactor, Non-PII Logger & GSM-7 SMS Formatter (`src/privacy.ts`, `src/sms/formatter.ts`)

**Files:**
- Create: `src/privacy.ts`
- Create: `src/sms/formatter.ts`
- Test: `tests/privacy.test.ts`
- Test: `tests/formatter.test.ts`

**Interfaces:**
- Consumes: Tool payload types (or plain typed interfaces shared from `src/tools/schemas.ts` — define pure payload interfaces in `src/sms/formatter.ts` or import types cleanly once Task 3 exists; keep `formatter.ts` accepting explicit typed payloads so Tasks 2 & 3 stay clean).
- Produces:
  - `src/privacy.ts`:
    - `export const REDACTION_TOKEN = '[DONNEE SENSIBLE MASQUEE]'`
    - `export function redactSensitiveText(input: string): { text: string; redactedCount: number }`
    - `export interface SafeLogEvent { requestId: string; event: string; tool?: string; status: string; channel?: string; telnyxMessageId?: string; durationMs?: number; errorCode?: string; redactedCount?: number }`
    - `export function logSafeEvent(entry: SafeLogEvent, writer?: (line: string) => void): void`
  - `src/sms/formatter.ts`:
    - `export function normalizeGsm7(input: string): string`
    - `export function truncateSms(text: string, maxLength?: number): string`
    - `export function formatReservationSms(data: ReservationSmsInput, callerPhone?: string): string`
    - `export function formatHospitalReturnSms(data: HospitalReturnSmsInput, callerPhone?: string): string`
    - `export function formatLateDriverSms(data: LateDriverSmsInput, callerPhone?: string): string`
    - `export function formatModifyCancelSms(data: ModifyCancelSmsInput, callerPhone?: string): string`
    - `export function formatCallbackSms(data: CallbackSmsInput, callerPhone?: string): string`

- [ ] **Step 1: Write the failing tests in `tests/privacy.test.ts` and `tests/formatter.test.ts`**

`tests/privacy.test.ts` asserts:
- Spaced & compact 13/15-digit French NIR (`1 85 05 13 055 123 45`, `2850513055123`, `2 54 12 2A 004 123 88`) are replaced by `[DONNEE SENSIBLE MASQUEE]`.
- French IBAN (`FR76 3000 6000 0112 3456 7890 189`) and valid Luhn 16-digit card numbers (`4532 1488 0343 6467`) are replaced by `[DONNEE SENSIBLE MASQUEE]`.
- French phone numbers (`06 38 51 81 37`, `+33 6 12 34 56 78`, `0491001122`) and Marseille postal codes/addresses (`13011 Marseille`) are NEVER falsely redacted (`redactedCount === 0`).
- `logSafeEvent` outputs JSON containing only allowlisted metadata keys and drops any extra/unexpected PII properties if passed via cast.

`tests/formatter.test.ts` asserts:
- `normalizeGsm7("Hôpital de la Timone — « œil » d’été 10€")` yields pure ASCII/GSM-7 (`Hopital de la Timone - " oeil " d'ete 10 EUR`) with zero non-GSM-7 chars.
- All 5 formatters produce the exact priority headers (`[NOUVELLE RESA]`, `[URGENT RETOUR HOPITAL]`, `[URGENT RETARD CHAUFFEUR]`, `[MODIFICATION]` / `[ANNULATION]`, `[RAPPEL URGENT]` / `[RAPPEL]`).
- Missing optional `callback_phone` falls back to `callerPhone`, or `Non renseigne` if both are absent.
- Verbose input (> 600 chars of notes/addresses) is truncated to `<= 450` chars while retaining the header line and patient callback phone.
- Embedded NIR inside `assistance_needs` or `summary` is redacted before SMS output.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/privacy.test.ts tests/formatter.test.ts`
Expected: FAIL (missing modules).

- [ ] **Step 3: Implement `src/privacy.ts` and `src/sms/formatter.ts`**

In `src/privacy.ts`: implement French NIR regex (sex `1|2`, year `\d{2}`, month `0[1-9]|1[0-2]|20`, dept `0[1-9]|[1-8]\d|9[0-5]|2[AB]|9[78]\d`, commune/order `6` digits, optional `2`-digit key with optional spaces/dashes), IBAN regex (`[A-Z]{2}\d{2}(?:[\s-]?[A-Z0-9]){11,30}`), and candidate 13-19 digit sequence Luhn checker (skipping `+33` / `0[1-9]` 10-digit phone numbers). In `src/sms/formatter.ts`: transliterate French accents + ligatures (`œ`/`æ`) + typographic punctuation (`’`, `«`, `»`, `—`, `–`, `€`) to clean ASCII GSM-7; build each of the 5 structured SMS layouts; run `redactSensitiveText` on all user-derived text; enforce `maxLength = 450` by truncating trailing detail lines with `...` while never cutting lines 1–2 (header + patient/phone).

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run tests/privacy.test.ts tests/formatter.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/privacy.ts src/sms/formatter.ts tests/privacy.test.ts tests/formatter.test.ts
git commit -m "feat: add NIR/IBAN/card privacy redactor, PII-safe logger, and GSM-7 SMS formatter"
```

---

### Task 3: Tool Schemas & Telnyx Tool Definitions (`src/tools/schemas.ts`)

**Files:**
- Create: `src/tools/schemas.ts`
- Test: `tests/schemas.test.ts`

**Interfaces:**
- Consumes: `src/sms/formatter.ts` (shared SMS payload shapes)
- Produces:
  - `export const TOOL_NAMES = ['enregistrer_reservation', 'demander_retour_hopital', 'signaler_retard_chauffeur', 'modifier_ou_annuler_transport', 'demander_rappel_responsable'] as const`
  - `export type ToolName = (typeof TOOL_NAMES)[number]`
  - `export function isToolName(name: string): name is ToolName`
  - `export function validateToolPayload(tool: ToolName, raw: unknown): { ok: true; data: ValidatedToolPayload } | { ok: false; issues: string[] }`
  - `export function buildTelnyxToolDefinitions(opts: { publicBaseUrl: string; webhookSecret: string; transfer?: { from: string; to: string; targetName: string } }): Array<Record<string, unknown>>`

- [ ] **Step 1: Write the failing test in `tests/schemas.test.ts`**

Assert:
- Valid payloads pass for all 5 tools.
- LLM quirks handled cleanly: `pickup_time: null` coerced to `undefined`, `ready_now: "oui"` / `"non"` / `true` coerced cleanly, `appointment_at_risk: "true"` coerced to `true`, extra unknown keys stripped without failing.
- Whitespace-only required strings (`patient_name: "   "`) fail validation with explicit `issues`.
- `buildTelnyxToolDefinitions` without `transfer` produces 6 tools (5 webhooks with `X-Webhook-Secret` header + `async: false` + 1 `hangup`) and NO `transfer` tool, and NEVER exposes a `to` / `recipient` phone parameter on any webhook tool.
- `buildTelnyxToolDefinitions` with `transfer` includes the `transfer` tool targeting the distinct configured number.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/schemas.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/tools/schemas.ts`**

Use Zod helpers for trimmed non-empty strings, nullish-to-undefined optional strings, and flexible French boolean coercion (`true | "oui" | "true" | "yes" -> true`, `false | "non" | "false" | "no" -> false`). Define the exact JSON Schemas (`body_parameters`) for Telnyx AI Assistant webhook tools matching Spec Section 5.3.

- [ ] **Step 4: Run test & typecheck**

Run: `npx vitest run tests/schemas.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/tools/schemas.ts tests/schemas.test.ts
git commit -m "feat: add Zod tool schemas and Telnyx tool definition builder"
```

---

### Task 4: Webhook Authentication (`src/auth.ts`) & Telnyx Messaging Client (`src/sms/telnyx-client.ts`)

**Files:**
- Create: `src/auth.ts`
- Create: `src/sms/telnyx-client.ts`
- Test: `tests/auth.test.ts`
- Test: `tests/telnyx-client.test.ts`

**Interfaces:**
- Consumes: `AppConfig` from `src/config.ts`
- Produces:
  - `src/auth.ts`:
    - `export function verifyWebhookSecret(provided: string | undefined, expected: string): boolean`
    - `export function verifyTelnyxSignature(opts: { rawBody: Buffer | string; signatureBase64: string | undefined; timestampHeader: string | undefined; publicKeyBase64: string; maxSkewSeconds?: number; nowSeconds?: number }): boolean`
  - `src/sms/telnyx-client.ts`:
    - `export type SmsSendResult = { ok: true; messageId: string; dryRun?: boolean } | { ok: false; errorCode: string; httpStatus?: number; retryable: boolean }`
    - `export async function sendDispatchSms(text: string, config: Pick<AppConfig, 'telnyxApiKey' | 'dispatchPhoneNumber' | 'telnyxMessagingProfileId' | 'telnyxSmsFrom' | 'dryRunSms'>, fetchImpl?: typeof fetch): Promise<SmsSendResult>`

- [ ] **Step 1: Write failing tests in `tests/auth.test.ts` and `tests/telnyx-client.test.ts`**

`tests/auth.test.ts`:
- `verifyWebhookSecret` accepts exact secret, rejects wrong secret, shorter/longer secret, and `undefined`.
- Generate a real ephemeral Ed25519 keypair via `crypto.generateKeyPairSync('ed25519')`, export raw 32-byte public key as base64 (exact Telnyx `/v2/public_key` format), sign `${timestamp}|${rawBody}` with non-canonical JSON spacing (`'{"a":  1, "b": "é"}'`). Verify `verifyTelnyxSignature` returns `true` for exact raw body, `false` if body whitespace is altered, `false` if timestamp is > 300s old or > 300s in future, `false` for invalid base64 signature.

`tests/telnyx-client.test.ts`:
- Success `200` returns `{ ok: true, messageId }` and sends exact `to: config.dispatchPhoneNumber`, `from: config.telnyxSmsFrom`, `messaging_profile_id: config.telnyxMessagingProfileId`, `Authorization: Bearer ...`.
- Transient `502` on attempt 1 followed by `200` on attempt 2 retries ONCE and succeeds.
- `403` (e.g., Telnyx code `10038` / sender error) does NOT retry (fetch called exactly once) and returns `{ ok: false, errorCode: 'TELNYX_403', retryable: false }`.
- Network timeout/abort retries once and returns `{ ok: false, errorCode: 'SMS_TIMEOUT_OR_NETWORK', retryable: true }`.
- `dryRunSms: true` returns `{ ok: true, messageId: 'dry-run-...', dryRun: true }` without invoking `fetch`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/auth.test.ts tests/telnyx-client.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/auth.ts` and `src/sms/telnyx-client.ts`**

In `src/auth.ts`: use `crypto.createHash('sha256')` + `crypto.timingSafeEqual` for `verifyWebhookSecret`; wrap raw 32-byte Ed25519 public key in standard SPKI DER prefix (`302a300506032b6570032100`) and call `crypto.verify(null, Buffer.from(`${ts}|${raw}`), publicKeyObj, sigBuf)`. In `src/sms/telnyx-client.ts`: `POST https://api.telnyx.com/v2/messages` with `AbortSignal.timeout(8000)`, max 1 retry (300ms backoff) on network error or `status >= 500`, zero retry on `4xx`.

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run tests/auth.test.ts tests/telnyx-client.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/auth.ts src/sms/telnyx-client.ts tests/auth.test.ts tests/telnyx-client.test.ts
git commit -m "feat: add Ed25519/secret webhook auth and resilient Telnyx SMS client"
```

---

### Task 5: Time Context & Express Webhook Server (`src/time.ts`, `src/server.ts`, `src/index.ts`)

**Files:**
- Create: `src/time.ts`
- Create: `src/server.ts`
- Create: `src/index.ts`
- Test: `tests/server.test.ts`

**Interfaces:**
- Consumes: `AppConfig` (`src/config.ts`), `verifyWebhookSecret` & `verifyTelnyxSignature` (`src/auth.ts`), `isToolName` & `validateToolPayload` (`src/tools/schemas.ts`), 5 SMS formatters (`src/sms/formatter.ts`), `sendDispatchSms` (`src/sms/telnyx-client.ts`), `logSafeEvent` (`src/privacy.ts`)
- Produces:
  - `src/time.ts`: `export function formatParisContext(now?: Date): { current_datetime_paris: string; current_date_iso_paris: string; current_day_paris: string }`
  - `src/server.ts`: `export interface ServerDeps { sendSms?: typeof sendDispatchSms; now?: () => Date; log?: typeof logSafeEvent }`, `export function createApp(config: AppConfig, deps?: ServerDeps): Express`

- [ ] **Step 1: Write failing tests in `tests/server.test.ts`**

Using `supertest` and a real Ed25519 test keypair, assert:
- `GET /health` returns `200` with `{ status: 'ok', service: 'central-taxi-telnyx', transfer_available: false }`.
- `POST /webhooks/telnyx/init` without valid Ed25519 signature returns `401`.
- `POST /webhooks/telnyx/init` with valid Ed25519 signature over raw non-canonical JSON returns `200` with `dynamic_variables.current_datetime_paris` in `Europe/Paris` (e.g. testing UTC `2026-12-19T23:30:00Z` yields `2026-12-20` in Paris!), `caller_phone`, and `transfer_available: "non"`.
- `POST /webhooks/tools/enregistrer_reservation` without `X-Webhook-Secret` returns `401`.
- `POST /webhooks/tools/enregistrer_reservation` with valid secret + payload calls `sendSms` once, returns `200 { ok: true, channel: 'sms', message_id, instruction_pour_sophie }`, and logs ZERO patient name/phone/address in `deps.log`.
- `POST /webhooks/tools/demander_retour_hopital` with `callback_phone` omitted uses caller header/fallback gracefully and returns `200 { ok: true }`.
- `POST /webhooks/tools/enregistrer_reservation` with blank required field returns `200 { ok: false, error_code: 'INVALID_PAYLOAD', ... }` (without calling `sendSms`).
- `POST /webhooks/tools/signaler_retard_chauffeur` when `sendSms` fails returns `200 { ok: false, error_code: 'SMS_DELIVERY_FAILED', instruction_pour_sophie }` instructing Sophie NOT to confirm transmission and to give `06 38 51 81 37` / `contact@central-taxi.fr`.
- `POST /webhooks/tools/unknown_tool` returns `404`.
- `POST /webhooks/telnyx/events` validates Ed25519 (`401` if invalid, `200 { received: true }` if valid) and logs only non-PII event type + call ID.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/server.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/time.ts`, `src/server.ts`, and `src/index.ts`**

Capture `rawBody` in `express.json({ limit: '64kb', verify: (req, _res, buf) => { req.rawBody = buf; } })`. Support extracting `caller_phone` from Telnyx init payloads (`body.data?.payload?.telnyx_end_user_target`, `body.data?.payload?.from`, `body.telnyx_end_user_target`, `body.from`). Also accept both flat JSON bodies and `{ arguments: {...} }` / `{ data: {...} }` wrappers on tool webhooks so Telnyx payload nesting variations never break parsing. Disable `x-powered-by`. In `src/index.ts`: load config, start server on `config.port` (`0.0.0.0`), handle `SIGTERM`/`SIGINT` cleanly.

- [ ] **Step 4: Run full unit/integration test suite & build**

Run: `npm test && npm run build`
Expected: ALL tests PASS, clean `dist/` compilation.

- [ ] **Step 5: Commit**

```bash
git add src/time.ts src/server.ts src/index.ts tests/server.test.ts
git commit -m "feat: add Express webhook server with Ed25519 init, 5 SMS tools, and Europe/Paris time"
```

---

### Task 6: Verbatim Prompts, Assistant Payload Builder & Telnyx CLI Scripts

**Files:**
- Create: `prompts/sophie-system-prompt.md` (verbatim from Spec Appendix A)
- Create: `prompts/tool-addendum.md`
- Create: `src/telnyx/assistant-config.ts`
- Create: `scripts/setup-telnyx.ts`
- Create: `scripts/attach-number.ts`
- Create: `scripts/test-sms.ts`
- Create: `README.md`
- Test: `tests/assistant-config.test.ts`

**Interfaces:**
- Consumes: `AppConfig` (`src/config.ts`), `buildTelnyxToolDefinitions` (`src/tools/schemas.ts`)
- Produces:
  - `src/telnyx/assistant-config.ts`: `export function buildAssistantPayload(opts: { systemPrompt: string; toolAddendum: string; publicBaseUrl: string; webhookSecret: string; model: string; voiceId: string; dataRetention: boolean; transfer?: { from: string; to: string } }): Record<string, unknown>`

- [ ] **Step 1: Write `prompts/sophie-system-prompt.md` (verbatim) and `prompts/tool-addendum.md`**

Copy Spec Appendix A character-for-character into `prompts/sophie-system-prompt.md`. Write concise `prompts/tool-addendum.md` covering: dynamic variables (`{{current_datetime_paris}}`, `{{caller_phone}}`, `{{transfer_available}}`), exact mapping of all 5 tools + `hangup`, `sans_pmt` disambiguation, `transfer_available === "non"` handling (explain manager unavailable right now, offer priority callback, call `demander_rappel_responsable` with `urgency: "haute"`), strict `ok: true` confirmation rule, and emergency 15/112 no-tool rule.

- [ ] **Step 2: Write the failing test in `tests/assistant-config.test.ts`**

Assert:
- Combined `instructions` starts verbatim with `prompts/sophie-system-prompt.md` and includes `{{current_datetime_paris}}` and `{{transfer_available}}`.
- `greeting` equals exact `'Bonjour, Central Taxi, Sophie, votre assistante virtuelle. Comment puis-je vous aider ?'`.
- `voice_settings.voice` uses the configured French voice; `transcription.language === 'fr'`; `privacy_settings.data_retention === false` when `dataRetention: false`; call recording is disabled.
- `dynamic_variables_webhook_url` points to `${publicBaseUrl}/webhooks/telnyx/init`.
- `tools` contains the 5 webhook tools + `hangup`, and includes `transfer` ONLY when `opts.transfer` is supplied.

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run tests/assistant-config.test.ts`
Expected: FAIL.

- [ ] **Step 4: Implement `src/telnyx/assistant-config.ts`, `scripts/setup-telnyx.ts`, `scripts/attach-number.ts`, `scripts/test-sms.ts`, and `README.md`**

- `scripts/setup-telnyx.ts`: loads `.env`, validates `TELNYX_API_KEY`, `PUBLIC_BASE_URL`, `WEBHOOK_SECRET`. Idempotently finds/creates Messaging Profile `Central Taxi SMS` (`whitelisted_destinations: ['FR']`), fetches `GET /v2/public_key`, ensures `FR` in Outbound Voice Profile if transfer is configured, creates or PATCHes assistant `Sophie - Central Taxi` (adjusting payload cleanly if Telnyx returns schema hints), and prints non-sensitive IDs (`assistant_id`, `messaging_profile_id`, `public_key`, SIP URI / TeXML app ID).
- `scripts/attach-number.ts`: accepts any Telnyx E.164 phone number (`+33...`, `+1...`, etc.), finds it via `GET /v2/phone_numbers`, attaches its `connection_id` to Sophie's TeXML/AI connection, and verifies via `GET`.
- `scripts/test-sms.ts`: defaults to `dryRunSms: true`; only sends a real test SMS to `+33638518137` when explicitly invoked with `--live`.
- `README.md`: concise operational guide (local test, Railway deployment, Telnyx Portal vocal test, attaching any test number or French `+33 9 74` / SIP forwarding from `06 38 51 81 37` with `**61*` / `**67*` / `**62*` GSM codes, and regenerating API key reminder).

- [ ] **Step 5: Run full test suite & build**

Run: `npm test && npm run typecheck && npm run build`
Expected: ALL tests PASS, 0 TS errors, clean `dist/`.

- [ ] **Step 6: Commit**

```bash
git add prompts/ src/telnyx/ scripts/ tests/assistant-config.test.ts README.md
git commit -m "feat: add verbatim Sophie prompt, Telnyx provisioning/attach scripts, and runbook"
```

---

### Task 7: Railway Deployment, Live Telnyx Provisioning & End-to-End Verification

**Files:**
- Local `.env` (untracked — gitignored)
- Railway project `central-taxi-telnyx` (under `@craigbarns` / `My Projects`)
- Live Telnyx Messaging Profile (`Central Taxi SMS`) + Live Telnyx AI Assistant (`Sophie - Central Taxi`)

- [ ] **Step 1: Provision Telnyx Messaging Profile & retrieve `TELNYX_PUBLIC_KEY`**

Generate a strong random `WEBHOOK_SECRET` (32 bytes hex). Create local untracked `.env` (verify `git status` does NOT show `.env`). Fetch `TELNYX_PUBLIC_KEY` and create/verify `Central Taxi SMS` Messaging Profile (`whitelisted_destinations: ["FR"]`).

- [ ] **Step 2: Create & deploy Railway project `central-taxi-telnyx`**

Using Railway MCP / CLI under `@craigbarns` (`My Projects`):
1. Create project `central-taxi-telnyx` and service `sophie-webhook`.
2. Generate public Railway HTTPS domain (`https://<service>.up.railway.app`).
3. Set Railway environment variables (`TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`, `WEBHOOK_SECRET`, `DISPATCH_PHONE_NUMBER=+33638518137`, `TELNYX_MESSAGING_PROFILE_ID`, `TELNYX_SMS_FROM=CentralTaxi`, `DRY_RUN_SMS=false`, `TELNYX_DATA_RETENTION=false`).
4. Deploy code via `railway up` and verify deployment reaches `SUCCESS`.

- [ ] **Step 3: Provision Sophie on Telnyx pointing to the live Railway URL**

Run `npm run setup:telnyx` with `PUBLIC_BASE_URL=https://<service>.up.railway.app`. Verify exact Telnyx API response (`200/201`) and confirm the created assistant via `GET /v2/ai/assistants/<assistant_id>` (prompt, greeting, French voice, Deepgram FR, `data_retention: false`, 5 webhook tools + `hangup`, `dynamic_variables_webhook_url`). If Telnyx API reports any field schema adjustment, update `src/telnyx/assistant-config.ts`, re-run `npm test`, commit the fix, and re-run `setup:telnyx`.

- [ ] **Step 4: Run live end-to-end verification checks**

1. `curl -sf https://<service>.up.railway.app/health` → expect `200` JSON `status: "ok"`, `transfer_available: false`.
2. Unauthenticated `POST https://<service>.up.railway.app/webhooks/tools/enregistrer_reservation` → expect `401`.
3. Unauthenticated `POST https://<service>.up.railway.app/webhooks/telnyx/init` → expect `401`.
4. Run `npm test && npm run typecheck && npm run build` locally and inspect `git status` (ensure `.env` is untracked/ignored and no secrets exist in git history).
5. Check available cheap/quickship test numbers on Telnyx (read-only) so we can give the user the exact 1-step option to test a real forwarded call from `06 38 51 81 37` + test SMS readiness (and report clearly if Telnyx requires Level 2 approval for `CentralTaxi`).
