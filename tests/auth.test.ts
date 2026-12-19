import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { verifyWebhookSecret, verifyTelnyxSignature } from '../src/auth.js';

function createEphemeralTelnyxKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  // Last 32 bytes of Ed25519 SPKI DER are the raw public key bytes (exact Telnyx /v2/public_key format)
  const rawPublicKeyBase64 = spki.subarray(spki.length - 32).toString('base64');
  return { rawPublicKeyBase64, privateKey };
}

function signPayload(privateKey: crypto.KeyObject, timestamp: string, rawBody: string): string {
  const sig = crypto.sign(null, Buffer.from(`${timestamp}|${rawBody}`, 'utf8'), privateKey);
  return sig.toString('base64');
}

describe('verifyWebhookSecret', () => {
  it('accepts exact matching secret and rejects wrong, different-length, or missing values', () => {
    expect(verifyWebhookSecret('my-secret-1234', 'my-secret-1234')).toBe(true);
    expect(verifyWebhookSecret('my-secret-1235', 'my-secret-1234')).toBe(false);
    expect(verifyWebhookSecret('short', 'my-secret-1234')).toBe(false);
    expect(verifyWebhookSecret(undefined, 'my-secret-1234')).toBe(false);
    expect(verifyWebhookSecret('', 'my-secret-1234')).toBe(false);
  });
});

describe('verifyTelnyxSignature', () => {
  it('verifies valid Ed25519 signature over exact raw body with non-canonical spacing', () => {
    const { rawPublicKeyBase64, privateKey } = createEphemeralTelnyxKeypair();
    const rawBody = '{"a":  1, "b": "é"}';
    const ts = '1700000000';
    const sig = signPayload(privateKey, ts, rawBody);

    expect(
      verifyTelnyxSignature({
        rawBody: Buffer.from(rawBody, 'utf8'),
        signatureBase64: sig,
        timestampHeader: ts,
        publicKeyBase64: rawPublicKeyBase64,
        nowSeconds: 1700000050,
      }),
    ).toBe(true);

    // Altered whitespace (e.g. re-serialized JSON.stringify) must fail
    expect(
      verifyTelnyxSignature({
        rawBody: Buffer.from('{"a":1,"b":"é"}', 'utf8'),
        signatureBase64: sig,
        timestampHeader: ts,
        publicKeyBase64: rawPublicKeyBase64,
        nowSeconds: 1700000050,
      }),
    ).toBe(false);
  });

  it('rejects expired or far-future timestamps (> 300s skew) and malformed signatures', () => {
    const { rawPublicKeyBase64, privateKey } = createEphemeralTelnyxKeypair();
    const rawBody = '{"event":"init"}';
    const ts = '1700000000';
    const sig = signPayload(privateKey, ts, rawBody);

    expect(
      verifyTelnyxSignature({
        rawBody,
        signatureBase64: sig,
        timestampHeader: ts,
        publicKeyBase64: rawPublicKeyBase64,
        nowSeconds: 1700000301,
      }),
    ).toBe(false);

    expect(
      verifyTelnyxSignature({
        rawBody,
        signatureBase64: sig,
        timestampHeader: ts,
        publicKeyBase64: rawPublicKeyBase64,
        nowSeconds: 1699999699,
      }),
    ).toBe(false);

    expect(
      verifyTelnyxSignature({
        rawBody,
        signatureBase64: 'not-valid-signature',
        timestampHeader: ts,
        publicKeyBase64: rawPublicKeyBase64,
        nowSeconds: 1700000010,
      }),
    ).toBe(false);
  });
});
