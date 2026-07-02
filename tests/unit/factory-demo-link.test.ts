// Unit tests for the demo signed-link primitive (plan 06, Phase 3). Pure — no
// DB. Proves the token is 256-bit, hash-only at rest, and that verification is
// hash-matched: the right token matches its own hash, a wrong/forged token does
// not, and mint stores only the hash (the raw token appears only in the URL).

import { describe, expect, it } from 'vitest';
import { tenantId } from '../../src/domain/types.js';
import {
  demoTokenMatches,
  generateDemoToken,
  hashDemoToken,
  mintDemoLink,
} from '../../src/factory/demo/link.js';

describe('demo link: token primitive', () => {
  it('generates a 256-bit base64url token (43 chars, no padding), unique per call', () => {
    const a = generateDemoToken();
    const b = generateDemoToken();
    expect(a).toHaveLength(43);
    expect(a).not.toContain('=');
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
  });

  it('hashes to a 32-byte sha256 buffer, deterministic per token', () => {
    const token = generateDemoToken();
    const h1 = hashDemoToken(token);
    const h2 = hashDemoToken(token);
    expect(h1).toHaveLength(32);
    expect(h1.equals(h2)).toBe(true);
  });

  it('demoTokenMatches accepts the right token and rejects a forged one', () => {
    const token = generateDemoToken();
    const hash = hashDemoToken(token);
    expect(demoTokenMatches(token, hash)).toBe(true);
    expect(demoTokenMatches(generateDemoToken(), hash)).toBe(false);
    expect(demoTokenMatches('not-a-real-token', hash)).toBe(false);
  });
});

describe('demo link: mint', () => {
  const owner = tenantId('11111111-1111-1111-1111-111111111111');
  const demo = tenantId('22222222-2222-2222-2222-222222222222');

  it('stores only the hash; the raw token appears only in the one-time fullUrl', () => {
    const link = mintDemoLink({
      baseUrl: 'https://demo.reeve.tools/',
      ownerTenantId: owner,
      demoTenantRef: demo,
    });
    // Hash matches the raw token; the persisted `url` carries NO token.
    expect(link.tokenHash.equals(hashDemoToken(link.token))).toBe(true);
    expect(link.url).toBe(`https://demo.reeve.tools/factory/demo/${demo}`);
    expect(link.url).not.toContain(link.token);
    // The one-time URL carries the raw token + owner, so a click resolves it.
    expect(link.fullUrl).toContain(`token=${link.token}`);
    expect(link.fullUrl).toContain(`owner=${owner}`);
  });

  it('expiry is now + ttl (window-relative), default TTL is positive', () => {
    const now = new Date();
    const link = mintDemoLink({
      baseUrl: 'https://demo.reeve.tools',
      ownerTenantId: owner,
      demoTenantRef: demo,
      ttlMs: 60_000,
      now,
    });
    expect(link.expiresAt.getTime()).toBe(now.getTime() + 60_000);
    // Default TTL (no ttlMs) is in the future.
    const def = mintDemoLink({
      baseUrl: 'https://x',
      ownerTenantId: owner,
      demoTenantRef: demo,
      now,
    });
    expect(def.expiresAt.getTime()).toBeGreaterThan(now.getTime());
  });
});
