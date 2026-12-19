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
import type { SmsSendResult } from './sms/telnyx-client.js';
import { dispatchSms } from './sms/dispatch.js';
import { formatDispatchEmail } from './email/formatter.js';
import { sendDispatchEmail } from './email/brevo-client.js';
import { logSafeEvent } from './privacy.js';
import { formatParisContext } from './time.js';

interface RequestWithRawBody extends Request {
  rawBody?: Buffer;
}

export interface ServerDeps {
  sendEmail?: typeof sendDispatchEmail;
  sendSms?: (text: string, config: AppConfig) => Promise<SmsSendResult>;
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

// Inspect the most recent exchange only, without persisting or logging speech.
// A model-supplied flag alone is insufficient if Vapi omits the exchange.
function checkTripConfirmation(
  args: unknown, message: Record<string, unknown> | undefined,
): 'confirmed' | 'pending' | 'unavailable' {
  const history = asRecord(message?.artifact);
  const turns = [history?.messages, history?.messagesOpenAIFormatted, message?.messages]
    .find((list): list is unknown[] =>
      Array.isArray(list) && list.some((item) => asRecord(item)?.role === 'user')
        && list.some((item) => ['bot', 'assistant'].includes(String(asRecord(item)?.role))),
    );
  if (!turns) return 'unavailable';
  if (asRecord(args)?.confirmation_trajet !== 'trajet_confirme') return 'pending';

  let answer = '';
  for (const item of turns.toReversed()) {
    const turn = asRecord(item);
    const words = pickString(turn?.message, turn?.content)
      ?.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, ' ').trim();
    if (!words) continue;
    if (turn?.role === 'user') {
      answer = words + ' ' + answer;
    } else if (answer && (turn?.role === 'bot' || turn?.role === 'assistant')) {
      if (/se termine|derniers chiffres|numero|vous rappeler sur/.test(words)) return 'pending';
      if (/\b(non|mais|attendez|erreur|plutot|rectifie|pas|sauf|change)\b/.test(answer)) return 'pending';
      const approval = /\b(oui|ok|exact|exactement|parfait|correct|confirme|tout bon|absolument|valide|c est (bien )?(ca|cela|bon)|d accord|tout a fait)\b/;
      const summaryQuestion = /c est bien (cela|ca)|confirmez vous|est ce (bien )?(correct|exact)/;
      return approval.test(answer) && summaryQuestion.test(words) ? 'confirmed' : 'pending';
    }
  }
  return 'pending';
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

interface ToolExecutionResult {
  httpStatus: number;
  body: Record<string, unknown>;
}

export function createApp(config: AppConfig, deps: ServerDeps = {}): Express {
  const sendSms = deps.sendSms ?? dispatchSms;
  const sendEmail = deps.sendEmail ?? sendDispatchEmail;
  const channel = config.dispatchChannel ?? 'sms';
  const dryRun = channel === 'email' ? config.dryRunEmail : config.dryRunSms;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? logSafeEvent;

  const app = express();
  app.disable('x-powered-by');

  app.use(
    express.json({
      limit: '512kb',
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

  async function executeToolCall(
    rawToolName: string,
    toolArgs: unknown,
    callerPhone: string | undefined,
    requestId: string,
  ): Promise<ToolExecutionResult> {
    const startedAt = Date.now();

    if (!isToolName(rawToolName)) {
      log({
        requestId,
        event: 'tool_unknown',
        status: 'not_found',
        errorCode: 'UNKNOWN_TOOL',
      });
      return {
        httpStatus: 404,
        body: { ok: false, error_code: 'UNKNOWN_TOOL' },
      };
    }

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
      return {
        httpStatus: 200,
        body: {
          ok: false,
          error_code: 'INVALID_PAYLOAD',
          missing_or_invalid: validated.issues,
          instruction_pour_sophie:
            "Certaines informations indispensables manquent ou sont invalides. Ne confirmez pas l'envoi ; demandez poliment l'information manquante au patient puis réessayez.",
        },
      };
    }

    const sendResult = channel === 'email'
      ? await sendEmail(formatDispatchEmail(validated.data, callerPhone, now()), config)
      : await sendSms(formatValidatedSms(validated.data, callerPhone), config);

    if (!sendResult.ok || sendResult.dryRun || dryRun) {
      const simulated = Boolean(dryRun || ('dryRun' in sendResult && sendResult.dryRun));
      const failureCode = `${channel.toUpperCase()}_${simulated ? 'DRY_RUN' : 'DELIVERY_FAILED'}`;
      log({
        requestId,
        event: `tool_${channel}_${simulated ? 'simulated' : 'failed'}`,
        tool: rawToolName,
        status: simulated ? 'dry_run' : 'error',
        channel,
        durationMs: Date.now() - startedAt,
        errorCode: sendResult.ok ? failureCode : sendResult.errorCode,
      });
      return {
        httpStatus: 200,
        body: {
          ok: false,
          error_code: failureCode,
          instruction_pour_sophie: simulated
            ? "Mode test. Aucun message envoyé. Ne confirmez pas la transmission."
            : "Échec technique de la transmission. NE DITES PAS que la demande a été transmise. Informez simplement le patient d'un souci technique temporaire et invitez-le à rappeler le 06 38 51 81 37 ou à écrire à contact@central-taxi.fr.",
        },
      };
    }

    log({
      requestId,
      event: `tool_${channel}_sent`,
      tool: rawToolName,
      status: 'ok',
      channel,
      telnyxMessageId: channel === 'sms' ? sendResult.messageId : undefined,
      durationMs: Date.now() - startedAt,
    });

    return {
      httpStatus: 200,
      body: {
        ok: true,
        channel,
        message_id: channel === 'sms' ? sendResult.messageId : requestId,
        instruction_pour_sophie:
          "Vous pouvez informer la personne que sa demande a bien été transmise à notre équipe. Le transport reste à confirmer par le responsable.",
      },
    };
  }

  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'central-taxi-telnyx',
      dispatch_channel: channel,
      ...(channel === 'email'
        ? { email_provider: 'brevo', dry_run_email: dryRun }
        : { sms_provider: config.smsProvider, dry_run_sms: dryRun }),
      transfer_available: config.transferAvailable,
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
    const callerPhone = extractCallerPhone(req.body, req);
    const toolArgs = extractToolArguments(req.body);
    const outcome = await executeToolCall(rawToolName, toolArgs, callerPhone, requestId);
    res.status(outcome.httpStatus).json(outcome.body);
  });

  app.post('/webhooks/vapi', async (req, res) => {
    const requestId = crypto.randomUUID();
    const providedSecret = req.header('x-vapi-secret') ?? req.header('x-webhook-secret');
    if (!verifyWebhookSecret(providedSecret, config.webhookSecret)) {
      log({
        requestId,
        event: 'vapi_auth_rejected',
        status: 'unauthorized',
        errorCode: 'INVALID_WEBHOOK_SECRET',
      });
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const root = asRecord(req.body);
    const message = asRecord(root?.message) ?? root;
    const messageType = pickString(message?.type) ?? 'unknown';

    if (messageType !== 'tool-calls') {
      log({
        requestId,
        event: `vapi_event:${messageType}`,
        status: 'received',
      });
      res.status(200).json({ received: true });
      return;
    }

    const callObj = asRecord(message?.call);
    const customerObj = asRecord(callObj?.customer) ?? asRecord(message?.customer);
    const callerPhone = pickString(customerObj?.number, req.header('x-caller-phone'));

    // Vapi may supply the same invocation in several representations.
    const rawCalls = [message?.toolCallList, message?.toolCalls, message?.toolWithToolCallList]
      .find((list): list is unknown[] => Array.isArray(list) && list.length > 0) ?? [];

    const results: Array<{ toolCallId: string; result: string }> = [];

    for (const item of rawCalls) {
      const wrapper = asRecord(item);
      const callRec = asRecord(wrapper?.toolCall) ?? wrapper;
      const toolCallId = pickString(callRec?.id);
      if (!toolCallId || results.some((result) => result.toolCallId === toolCallId)) continue;
      const fnRec = asRecord(callRec?.function);
      const toolName = pickString(fnRec?.name, callRec?.name) ?? '';
      let rawArgs: unknown = fnRec?.arguments ?? callRec?.arguments ?? callRec?.parameters ?? {};
      if (typeof rawArgs === 'string') {
        try {
          rawArgs = JSON.parse(rawArgs);
        } catch {
          rawArgs = {};
        }
      }

      const confirmation = toolName === 'enregistrer_reservation'
        ? checkTripConfirmation(rawArgs, message)
        : 'confirmed';
      if (confirmation !== 'confirmed') {
        const missing = confirmation === 'unavailable';
        log({ requestId, event: 'vapi_confirmation_required', tool: toolName, status: confirmation });
        results.push({
          toolCallId,
          result: JSON.stringify({
            ok: false,
            error_code: missing ? 'CONFIRMATION_UNAVAILABLE' : 'CONFIRMATION_REQUIRED',
            instruction_pour_sophie: missing
              ? "Aucun message envoyé. Vérification indisponible. Proposez un rappel par le responsable et attendez l'accord avant de demander le rappel."
              : "Aucun message envoyé. Résumez le trajet, demandez « C'est bien cela ? » et attendez la confirmation du trajet avant de réessayer.",
          }),
        });
        continue;
      }
      const outcome = await executeToolCall(toolName, rawArgs, callerPhone, requestId);
      results.push({
        toolCallId,
        result: JSON.stringify(outcome.body),
      });
    }

    if (!results.length) {
      log({ requestId, event: 'vapi_tool_calls_invalid', status: 'invalid' });
      res.status(400).json({ ok: false, error_code: 'INVALID_TOOL_CALLS' });
      return;
    }
    res.status(200).json({ results });
  });

  // Malformed JSON / payload too large / unhandled error handler without leaking body PII
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const errStatus =
      err && typeof err === 'object' && 'status' in err
        ? (err as { status?: number }).status
        : undefined;
    const isSyntaxErr = err instanceof SyntaxError && errStatus === 400;
    const isTooLarge = errStatus === 413;
    const statusCode = isSyntaxErr ? 400 : isTooLarge ? 413 : 500;
    const errorCode = isSyntaxErr
      ? 'INVALID_JSON'
      : isTooLarge
        ? 'PAYLOAD_TOO_LARGE'
        : 'INTERNAL_ERROR';
    log({
      requestId: crypto.randomUUID(),
      event: 'http_error',
      status: 'error',
      errorCode,
    });
    res.status(statusCode).json({
      ok: false,
      error_code: errorCode,
    });
  });

  return app;
}
