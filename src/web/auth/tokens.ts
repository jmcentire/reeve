// Token generation and hashing primitives for magic links and sessions.
//
// Tokens are 256 bits of cryptographic randomness. The plaintext token is
// shown to the recipient once (in an email or a cookie); only the SHA-256
// hash is stored in the database. Comparison on redemption uses
// constant-time equality to prevent timing attacks.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// Generate a 256-bit random token, encoded base64url for safe URL/cookie use.
// 32 bytes → 43-character base64url string with no padding.
export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

// SHA-256 of the token. 32 bytes raw, suitable for storing as BYTEA.
export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

// Constant-time equality between a presented token's hash and an expected
// stored hash. timingSafeEqual requires equal-length buffers, which is
// always the case here since SHA-256 always produces 32 bytes.
export function tokensMatch(presented: string, expectedHash: Buffer): boolean {
  const presentedHash = hashToken(presented);
  if (presentedHash.length !== expectedHash.length) return false;
  return timingSafeEqual(presentedHash, expectedHash);
}
