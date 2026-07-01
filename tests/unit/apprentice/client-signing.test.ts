// Contract test for the apprentice request signer.
//
// This asserts the reeve client produces exactly the `X-Signature` the
// apprentice server verifies. The server side is
// `SecurityConfig._check_hmac` in
// ~/Code/apprentice/src/apprentice/cli/serve.py, run with `--auth hmac`
// per apprentice.conf.d/Dockerfile. Its contract:
//
//   X-Signature = HMAC-SHA256(secret, f"{method}\n{path}\n{body}").hexdigest()
//
// We do NOT stand up a live server. Instead we (a) pin golden hex
// vectors and (b) re-implement the server's verifier here from the
// documented formula, then prove a correctly-signed request verifies
// while any tamper (body / path / method / secret) does not.
//
// Replay note: the server binds only method+path+body — no timestamp or
// nonce — so signing is deterministic across wall-clock time. That is
// exercised below and documents that replay protection is a pending
// server-side change, not a client bug.

import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  type ApprenticeSignatureInput,
  signApprenticeRequest,
} from '../../../src/apprentice/client.ts';

// Independent re-implementation of the apprentice server's HMAC verifier
// (serve.py `_check_hmac`). Constructed from the documented formula, not
// by calling the client's signer, so a regression in the signer's
// message layout (extra field, reordering, base64, timestamp) is caught.
function serverExpectedSignature(
  secret: string,
  method: string,
  path: string,
  body: string,
): string {
  const message = `${method}\n${path}\n${body}`;
  return createHmac('sha256', secret).update(message, 'utf8').digest('hex');
}

// Models the server's constant-time compare_digest acceptance check.
function serverAccepts(
  secret: string,
  method: string,
  path: string,
  body: string,
  presentedSignature: string,
): boolean {
  return serverExpectedSignature(secret, method, path, body) === presentedSignature;
}

const SECRET = 'shared-hmac-secret';
const RUN_BODY = JSON.stringify({ task_name: '2f3a:send_email_reply', input: { x: 1 } });

const RUN_INPUT: ApprenticeSignatureInput = {
  secret: SECRET,
  method: 'POST',
  path: '/v1/run',
  body: RUN_BODY,
};

describe('signApprenticeRequest', () => {
  it('matches the golden vector for a POST /v1/run request', () => {
    // Golden hex is the value the deployed apprentice server recomputes
    // and compares against; changing the scheme changes this constant.
    expect(signApprenticeRequest(RUN_INPUT)).toBe(
      '6119e7161ff12a9cdc56ea35f77fe23e2085d9d45f7c5332cf840a9006167424',
    );
  });

  it('matches the golden vector for a body-less GET /v1/status request', () => {
    expect(
      signApprenticeRequest({ secret: SECRET, method: 'GET', path: '/v1/status', body: '' }),
    ).toBe('3291c98700afce85df048e5c51f2219870041dcbb31483073eeca1bf9593b9e3');
  });

  it('produces a 64-char lowercase hex digest', () => {
    const sig = signApprenticeRequest(RUN_INPUT);
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic for fixed inputs (no timestamp/nonce in the signed material)', () => {
    const a = signApprenticeRequest(RUN_INPUT);
    const b = signApprenticeRequest(RUN_INPUT);
    expect(a).toBe(b);
  });

  it('agrees with an independent implementation of the server verifier', () => {
    expect(signApprenticeRequest(RUN_INPUT)).toBe(
      serverExpectedSignature(SECRET, 'POST', '/v1/run', RUN_BODY),
    );
  });

  it('produces a signature the modeled server accepts for the exact tuple', () => {
    const sig = signApprenticeRequest(RUN_INPUT);
    expect(serverAccepts(SECRET, 'POST', '/v1/run', RUN_BODY, sig)).toBe(true);
  });

  describe('tamper detection (server would reject)', () => {
    it('rejects a body tampered in transit', () => {
      const sig = signApprenticeRequest(RUN_INPUT);
      const tamperedBody = JSON.stringify({ task_name: '2f3a:send_email_reply', input: { x: 2 } });
      expect(serverAccepts(SECRET, 'POST', '/v1/run', tamperedBody, sig)).toBe(false);
    });

    it('rejects a path tampered in transit', () => {
      const sig = signApprenticeRequest(RUN_INPUT);
      expect(serverAccepts(SECRET, 'POST', '/v1/feedback', RUN_BODY, sig)).toBe(false);
    });

    it('rejects a method tampered in transit', () => {
      const sig = signApprenticeRequest(RUN_INPUT);
      expect(serverAccepts(SECRET, 'GET', '/v1/run', RUN_BODY, sig)).toBe(false);
    });

    it('rejects a signature produced with the wrong secret', () => {
      const sig = signApprenticeRequest({ ...RUN_INPUT, secret: 'attacker-secret' });
      expect(serverAccepts(SECRET, 'POST', '/v1/run', RUN_BODY, sig)).toBe(false);
    });
  });

  describe('signed-field sensitivity', () => {
    it('changes the signature when the body changes', () => {
      const base = signApprenticeRequest(RUN_INPUT);
      const other = signApprenticeRequest({ ...RUN_INPUT, body: `${RUN_BODY} ` });
      expect(other).not.toBe(base);
    });

    it('changes the signature when the path changes', () => {
      const base = signApprenticeRequest(RUN_INPUT);
      const other = signApprenticeRequest({ ...RUN_INPUT, path: '/v1/status' });
      expect(other).not.toBe(base);
    });

    it('changes the signature when the method changes', () => {
      const base = signApprenticeRequest(RUN_INPUT);
      const other = signApprenticeRequest({ ...RUN_INPUT, method: 'GET' });
      expect(other).not.toBe(base);
    });

    it('changes the signature when the secret changes', () => {
      const base = signApprenticeRequest(RUN_INPUT);
      const other = signApprenticeRequest({ ...RUN_INPUT, secret: `${SECRET}x` });
      expect(other).not.toBe(base);
    });
  });
});
