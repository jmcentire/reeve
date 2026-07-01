// CSRF token for the no-JS factory intake wizard.
//
// The token is a keyed HMAC of the caller's own session token:
//   csrf = base64url(HMAC-SHA256(key = rawSessionToken, msg = "reeve/factory/intake"))
//
// This is a stateless synchronizer token bound to the session. A cross-site
// attacker can cause the victim's browser to SEND the session cookie but
// cannot READ it (HttpOnly + same-origin), so it cannot compute this HMAC —
// which is exactly what CSRF defends against. No server-side storage and no
// JavaScript required: the token is rendered into a hidden form field and
// re-derived + constant-time compared on POST. Rotating the session rotates
// the token automatically.

import { createHmac, timingSafeEqual } from 'node:crypto';

const CSRF_CONTEXT = 'reeve/factory/intake';

export function factoryCsrfToken(rawSessionToken: string): string {
  return createHmac('sha256', rawSessionToken).update(CSRF_CONTEXT).digest('base64url');
}

// Constant-time comparison. Returns false on any length/format mismatch rather
// than throwing, so a malformed submitted token is simply rejected.
export function verifyFactoryCsrf(rawSessionToken: string, presented: string | undefined): boolean {
  if (!presented) return false;
  const expected = factoryCsrfToken(rawSessionToken);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const presentedBuf = Buffer.from(presented, 'utf8');
  if (expectedBuf.length !== presentedBuf.length) return false;
  return timingSafeEqual(expectedBuf, presentedBuf);
}
