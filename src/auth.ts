import crypto from 'node:crypto';

// Standard ASN.1 SPKI DER prefix for raw 32-byte Ed25519 public key
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function verifyWebhookSecret(
  provided: string | undefined,
  expected: string,
): boolean {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

export interface VerifyTelnyxSignatureOptions {
  rawBody: Buffer | string;
  signatureBase64: string | undefined;
  timestampHeader: string | undefined;
  publicKeyBase64: string;
  maxSkewSeconds?: number;
  nowSeconds?: number;
}

export function verifyTelnyxSignature(opts: VerifyTelnyxSignatureOptions): boolean {
  const {
    rawBody,
    signatureBase64,
    timestampHeader,
    publicKeyBase64,
    maxSkewSeconds = 300,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = opts;

  if (!signatureBase64 || !timestampHeader || !publicKeyBase64) return false;

  const trimmedTs = timestampHeader.trim();
  if (!/^\d{9,12}$/.test(trimmedTs)) return false;
  const timestamp = Number(trimmedTs);
  if (!Number.isFinite(timestamp)) return false;
  if (Math.abs(nowSeconds - timestamp) > maxSkewSeconds) return false;

  try {
    const rawPubKey = Buffer.from(publicKeyBase64.trim(), 'base64');
    if (rawPubKey.length !== 32) return false;

    const sig = Buffer.from(signatureBase64.trim(), 'base64');
    if (sig.length !== 64) return false;

    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, rawPubKey]);
    const keyObject = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });

    const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
    const signedPayload = Buffer.concat([Buffer.from(`${trimmedTs}|`, 'utf8'), bodyBuf]);

    return crypto.verify(null, signedPayload, keyObject, sig);
  } catch {
    return false;
  }
}
