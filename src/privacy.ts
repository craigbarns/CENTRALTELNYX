export const REDACTION_TOKEN = '[DONNEE SENSIBLE MASQUEE]';

export interface SafeLogEvent {
  requestId: string;
  event: string;
  tool?: string;
  status: string;
  channel?: string;
  telnyxMessageId?: string;
  durationMs?: number;
  errorCode?: string;
  redactedCount?: number;
}

// French NIR (13 digits + optional 2-digit key):
// sex [12], year 2 digits, month 01-12 or 20, dept (01-95, 2A/2B, 97x/98x, 99), commune+order (6 digits), optional key (2 digits)
const FRENCH_NIR_REGEX =
  /\b[12][\s.-]?\d{2}[\s.-]?(?:0[1-9]|1[0-2]|20)[\s.-]?(?:2[ABab]|9[78]\d|0[1-9]|[1-8]\d|9[0-59])[\s.-]?\d{3}[\s.-]?\d{3}(?:[\s.-]?\d{2})?\b/g;

// IBAN: 2-letter country + 2 check digits + either compact 11-30 alnum or spaced/dashed chunks
// Spaced chunks must contain a digit or be uppercase so trailing French words (e.g. "svp") are never swallowed.
const IBAN_REGEX =
  /\b(?:[A-Z]{2}|[a-z]{2})\d{2}(?:[A-Za-z0-9]{11,30}|(?:[\s-](?:(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{1,4}|[A-Z]{2,4})){3,8})\b/g;

// Candidate payment card sequences (13 to 19 digits with optional spaces or dashes)
const CARD_CANDIDATE_REGEX = /(?<!\+)(?<!\d)\d(?:[\s-]?\d){12,18}(?!\d)/g;

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (Number.isNaN(d)) return false;
    if (shouldDouble) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

export function redactSensitiveText(input: string): { text: string; redactedCount: number } {
  let redactedCount = 0;

  let text = input.replace(IBAN_REGEX, (match) => {
    const compact = match.replace(/[\s-]/g, '');
    if (compact.length >= 15 && compact.length <= 34 && /\d/.test(compact.slice(4))) {
      redactedCount += 1;
      return REDACTION_TOKEN;
    }
    return match;
  });

  text = text.replace(FRENCH_NIR_REGEX, (match) => {
    const compact = match.replace(/[\s.-]/g, '');
    if (compact.length === 13 || compact.length === 15) {
      redactedCount += 1;
      return REDACTION_TOKEN;
    }
    return match;
  });

  text = text.replace(CARD_CANDIDATE_REGEX, (match) => {
    const digits = match.replace(/[\s-]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
      redactedCount += 1;
      return REDACTION_TOKEN;
    }
    return match;
  });

  return { text, redactedCount };
}

export function logSafeEvent(
  entry: SafeLogEvent,
  writer: (line: string) => void = (line) => console.log(line),
): void {
  const safe: Record<string, unknown> = {
    ts: new Date().toISOString(),
    requestId: entry.requestId,
    event: entry.event,
    status: entry.status,
  };
  if (entry.tool !== undefined) safe.tool = entry.tool;
  if (entry.channel !== undefined) safe.channel = entry.channel;
  if (entry.telnyxMessageId !== undefined) safe.telnyxMessageId = entry.telnyxMessageId;
  if (entry.durationMs !== undefined) safe.durationMs = entry.durationMs;
  if (entry.errorCode !== undefined) safe.errorCode = entry.errorCode;
  if (entry.redactedCount !== undefined) safe.redactedCount = entry.redactedCount;

  writer(JSON.stringify(safe));
}
