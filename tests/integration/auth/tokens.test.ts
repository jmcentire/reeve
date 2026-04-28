// Token primitives: random generation, hashing, constant-time comparison.

import { describe, expect, it } from 'vitest';
import { generateToken, hashToken, tokensMatch } from '../../../src/web/auth/tokens.js';

describe('auth tokens', () => {
  it('generates 43-character base64url tokens (256 bits of entropy)', () => {
    const token = generateToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('generates unique tokens across calls', () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      tokens.add(generateToken());
    }
    expect(tokens.size).toBe(1000);
  });

  it('hashes are 32 bytes (sha256)', () => {
    const hash = hashToken(generateToken());
    expect(hash.length).toBe(32);
  });

  it('hashes are deterministic for the same input', () => {
    const token = generateToken();
    expect(hashToken(token).equals(hashToken(token))).toBe(true);
  });

  it('hashes differ for different inputs', () => {
    expect(hashToken('a').equals(hashToken('b'))).toBe(false);
  });

  it('tokensMatch returns true for the right token', () => {
    const token = generateToken();
    const hash = hashToken(token);
    expect(tokensMatch(token, hash)).toBe(true);
  });

  it('tokensMatch returns false for the wrong token', () => {
    const tokenA = generateToken();
    const tokenB = generateToken();
    expect(tokensMatch(tokenA, hashToken(tokenB))).toBe(false);
  });
});
