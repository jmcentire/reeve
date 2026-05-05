// Unit tests for the invite-token primitives. Pure crypto + format
// checks; no DB. The integration tests cover persistence behavior.

import { describe, expect, it } from 'vitest';
import {
  generateInviteToken,
  hashInviteToken,
  statusOfInvite,
  type OperatorInvite,
} from '../../src/persistence/operator-invites.ts';
import { operatorId, tenantId } from '../../src/domain/types.ts';

describe('generateInviteToken', () => {
  it('produces a 64-character hex string (32 random bytes)', () => {
    const token = generateInviteToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('produces a different token on every call', () => {
    const tokens = new Set<string>();
    for (let i = 0; i < 100; i += 1) tokens.add(generateInviteToken());
    expect(tokens.size).toBe(100);
  });
});

describe('hashInviteToken', () => {
  it('produces a 64-character hex string (SHA-256)', () => {
    const hash = hashInviteToken('any-input');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic — same input → same hash', () => {
    const t = 'abc123';
    expect(hashInviteToken(t)).toBe(hashInviteToken(t));
  });

  it('different inputs → different hashes', () => {
    expect(hashInviteToken('a')).not.toBe(hashInviteToken('b'));
  });

  it('empty input is hashable but distinct from any other hash', () => {
    const empty = hashInviteToken('');
    expect(empty).toMatch(/^[0-9a-f]{64}$/);
    expect(empty).not.toBe(hashInviteToken('not empty'));
  });
});

describe('round-trip: generate then hash', () => {
  it('generated token hashes to a stable 64-char value', () => {
    const raw = generateInviteToken();
    const h = hashInviteToken(raw);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    // Re-hashing yields the same hash.
    expect(hashInviteToken(raw)).toBe(h);
  });
});

describe('statusOfInvite', () => {
  function makeInvite(overrides: Partial<OperatorInvite> = {}): OperatorInvite {
    const now = new Date('2026-05-05T00:00:00Z');
    return {
      id: '00000000-0000-4000-8000-000000000001',
      tenantId: tenantId('00000000-0000-4000-8000-000000000010'),
      email: 'inv@example.com',
      role: 'journeyman',
      displayName: null,
      invitedBy: operatorId('00000000-0000-4000-8000-000000000020'),
      expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
      acceptedAt: null,
      acceptedOperatorId: null,
      revokedAt: null,
      revokedBy: null,
      createdAt: now,
      ...overrides,
    };
  }

  const FIXED_NOW = new Date('2026-05-05T12:00:00Z');

  it('returns "pending" for a fresh, non-expired invite', () => {
    expect(statusOfInvite(makeInvite(), FIXED_NOW)).toBe('pending');
  });

  it('returns "accepted" when accepted_at is set, regardless of expiry', () => {
    const invite = makeInvite({ acceptedAt: FIXED_NOW });
    expect(statusOfInvite(invite, FIXED_NOW)).toBe('accepted');
  });

  it('returns "revoked" when revoked_at is set, even if also accepted', () => {
    const invite = makeInvite({
      acceptedAt: FIXED_NOW,
      revokedAt: FIXED_NOW,
    });
    expect(statusOfInvite(invite, FIXED_NOW)).toBe('revoked');
  });

  it('returns "expired" when past expires_at and not accepted/revoked', () => {
    const invite = makeInvite({
      expiresAt: new Date('2026-05-04T00:00:00Z'),
    });
    expect(statusOfInvite(invite, FIXED_NOW)).toBe('expired');
  });
});
