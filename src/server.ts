import crypto from 'node:crypto';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import type { AppConfig } from './config.js';
import { verifyWebhookSecret, verifyTelnyxSignature } from './auth.js';
import { isToolName, validateToolPayload, type ValidatedToolPayload } from './tools/schemas.js';
import {
  formatReservationSms,
  formatHospitalReturnSms,
  formatLateDriverSms,
  formatModifyCancelSms,
  formatCallbackSms,
} from './sms/formatter.js';
import { sendDispatchSms } from './sms/telnyx-client.js';
import { logSafeEvent } from './privacy.js';
import { formatParisContext } from './time.js';

interface RequestWithRawBody extends Request {
  rawBody?: Buffer;
}

export interface ServerDeps {
  sendSms?: typeof sendDispatchSms;
  now?: () => Date;
  log?: typeof logSafeEvent;
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return undefined;
}

function pickString(...candidates: unknown[]): string | undefined {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) {
      return c.trim();
    }
  }
  return undefined;
}

function extractCallerPhone(body: unknown, req: Request): string | undefined {
  const root = asRecord(body);
  const data = asRecord(root?.data);
  const payload = asRecord(data?.payload);
  return pickString(
    payload?.telnyx_end_user_target,
    payload?.from,
    root?.telnyx_end_user_target,
    root?.from,
    req.header('x-caller-phone'),
  );
}

function extractToolArguments(body: unknown): unknown {
  const root = asRecord(body);
  if (!root) return body;
  if (asRecord(root.arguments)) return root.arguments;
  if (asRecord(root.parameters)) return root.parameters;
  if (asRecord(root.data)) return root.data;
  return root;
}

function formatValidatedSms(validated: ValidatedToolPayload, callerPhone?: string): string {
  switch (validated.tool) {
    case 'enregistrer_reservation':
      return formatReservationSms(validated.payload, callerPhone);
    case 'demander_retour_hopital':
      return formatHospitalReturnSms(validated.payload, callerPhone);
    case 'signaler_retard_chauffeur':
      return formatLateDriverSms(validated.payload, callerPhone);
    case 'modifier_ou_annuler_transport':
      return formatModifyCancelSms(validated.payload, callerPhone);
    case 'demander_rappel_responsable':
      return formatCallbackSms(validated.payload, callerPhone);
  }
}

export function createApp(config: AppConfig, deps: ServerDeps = {}): Express {
  const sendSms = deps.sendSms ?? sendDispatchSms;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? logSafeEvent;

  const app = express();
  app.disable('x-powered-by');

  app.use(
    express.json({
      limit: '64kb',
      verify: (req, _res, buf) => {
        (req as RequestWithRawBody).rawBody = Buffer.from(buf);
      },
    }),
  );

  // Security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'central-taxi-telnyx',
      transfer_available: config.transferAvailable,
      dry_run_sms: config.dryRunSms,
    });
  });

  const requireEd25519 = (req: Request, res: Response, next: NextFunction): void => {
    const rawBody = (req as RequestWithRawBody).rawBody ?? Buffer.from('', 'utf8');
    const valid = verifyTelnyxSignature({
      rawBody,
      signatureBase64: req.header('telnyx-signature-ed25519'),
      timestampHeader: req.header('telnyx-timestamp'),
      publicKeyBase64: config.telnyxPublicKey,
      nowSeconds: Math.floor(now().getTime() / 1000),
    });

    if (!valid) {
      log({
        requestId: crypto.randomUUID(),
        event: 'telnyx_signature_rejected',
        status: 'unauthorized',
        errorCode: 'INVALID_SIGNATURE',
      });
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  };

  app.post('/webhooks/telnyx/init', requireEd25519, (req, res) => {
    const requestId = crypto.randomUUID();
    const paris = formatParisContext(now());
    const callerPhone = extractCallerPhone(req.body, req) ?? 'inconnu';

    log({
      requestId,
      event: 'telnyx_init',
      status: 'ok',
    });

    res.status(200).json({
      dynamic_variables: {
        current_datetime_paris: paris.current_datetime_paris,
        current_date_iso_paris: paris.current_date_iso_paris,
        current_day_paris: paris.current_day_paris,
        caller_phone: callerPhone,
        transfer_available: config.transferAvailable ? 'oui' : 'non',
      },
    });
  });

  app.post('/webhooks/telnyx/events', requireEd25519, (req, res) => {
    const requestId = crypto.randomUUID();
    const root = asRecord(req.body);
    const data = asRecord(root?.data);
    const eventType = pickString(data?.event_type, root?.event_type) ?? 'unknown';

    log({
      requestId,
      event: `telnyx_event:${eventType}`,
      status: 'received',
    });

    res.status(200).json({ received: true });
  });

  app.post('/webhooks/tools/:toolName', async (req, res) => {
    const requestId = crypto.randomUUID();
    const startedAt = Date.now();

    const providedSecret = req.header('x-webhook-secret');
    if (!verifyWebhookSecret(providedSecret, config.webhookSecret)) {
      log({
        requestId,
        event: 'tool_auth_rejected',
        status: 'unauthorized',
        errorCode: 'INVALID_WEBHOOK_SECRET',
      });
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const rawToolName = req.params.toolName ?? '';
    if (!isToolName(rawToolName)) {
      log({
        requestId,
        event: 'tool_unknown',
        status: 'not_found',
        errorCode: 'UNKNOWN_TOOL',
      });
      res.status(404).json({ ok: false, error_code: 'UNKNOWN_TOOL' });
      return;
    }

    const callerPhone = extractCallerPhone(req.body, req);
    const toolArgs = extractToolArguments(req.body);
    const validated = validateToolPayload(rawToolName, toolArgs);

    if (!validated.ok) {
      log({
        requestId,
        event: 'tool_validation_failed',
        tool: rawToolName,
        status: 'invalid',
        durationMs: Date.now() - startedAt,
        errorCode: 'INVALID_PAYLOAD',
      });
      res.status(200).json({
        ok: false,
        error_code: 'INVALID_PAYLOAD',
        missing_or_invalid: validated.issues,
        instruction_pour_sophie:
          "Certaines informations indispensables manquent ou sont invalides. Ne confirmez pas l'envoi ; demandez poliment l'information manquante au patient puis réessayez.",
      });
      return;
    }

    const smsText = formatValidatedSms(validated.data, callerPhone);
    const sendResult = await sendSms(smsText, config);

    if (!sendResult.ok) {
      log({
        requestId,
        event: 'tool_sms_failed',
        tool: rawToolName,
        status: 'error',
        channel: 'sms',
        durationMs: Date.now() - startedAt,
        errorCode: sendResult.errorCode,
      });
      res.status(200).json({
        ok: false,
        error_code: 'SMS_DELIVERY_FAILED',
        instruction_pour_sophie:
          "Échec technique de la transmission. NE DITES PAS que la demande a été transmise. Informez simplement le patient d'un souci technique temporaire et invitez-le à rappeler le 06 38 51 81 37 ou à écrire à contact@central-taxi.fr.",
      });
      return;
    }

    log({
      requestId,
      event: 'tool_sms_sent',
      tool: rawToolName,
      status: 'ok',
      channel: 'sms',
      telnyxMessageId: sendResult.messageId,
      durationMs: Date.now() - startedAt,
    });

    res.status(200).json({
      ok: true,
      channel: 'sms',
      message_id: sendResult.messageId,
      instruction_pour_sophie:
        "Transmission SMS confirmée au responsable. Vous pouvez maintenant informer le patient que sa demande a bien été transmise à notre équipe.",
    });
  });

  // Malformed JSON / unhandled error handler without leaking body PII
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const isSyntaxErr =
      err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400;
    log({
      requestId: crypto.randomUUID(),
      event: 'http_error',
      status: 'error',
      errorCode: isSyntaxErr ? 'INVALID_JSON' : 'INTERNAL_ERROR',
    });
    res.status(isSyntaxErr ? 400 : 500).json({
      ok: false,
      error_code: isSyntaxErr ? 'INVALID_JSON' : 'INTERNAL_ERROR',
    });
  });

  return app;
}
