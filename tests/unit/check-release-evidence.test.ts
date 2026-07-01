import { describe, expect, it } from 'vitest';
import {
  type ReleaseEvidence,
  evaluateReleaseEvidence,
} from '../../ops/scripts/check-release-evidence.js';

function evidence(overrides: Partial<ReleaseEvidence> = {}): ReleaseEvidence {
  return {
    schema_version: 1,
    release_commit: 'abc123',
    gates: [
      {
        id: 'page_delivery',
        required_for: ['production'],
        status: 'complete',
        allow_accepted: false,
        owner: 'founder',
        reviewed_at: '2026-06-16T22:00:00Z',
        evidence: ['BetterStack incident receipt 123'],
      },
      {
        id: 'signet_boundary',
        required_for: ['production'],
        status: 'accepted',
        allow_accepted: true,
        owner: 'founder',
        reviewed_at: '2026-06-16T22:00:00Z',
        evidence: ['Founder acceptance record'],
      },
      {
        id: 'thirty_days',
        required_for: ['enterprise_claim'],
        status: 'pending',
        allow_accepted: false,
        owner: 'founder',
        reviewed_at: null,
        evidence: [],
      },
    ],
    ...overrides,
  };
}

describe('evaluateReleaseEvidence', () => {
  it('passes completed production gates with commit-matched receipts', () => {
    const checks = evaluateReleaseEvidence({
      evidence: evidence(),
      scope: 'production',
      expectedCommit: 'abc123',
    });
    expect(checks.every((check) => check.status === 'pass')).toBe(true);
  });

  it('fails a stale release commit and incomplete required evidence', () => {
    const stale = evidence({
      release_commit: 'old-commit',
      gates: [
        {
          id: 'page_delivery',
          required_for: ['production'],
          status: 'pending',
          allow_accepted: false,
          owner: 'founder',
          reviewed_at: null,
          evidence: [],
        },
      ],
    });
    const checks = evaluateReleaseEvidence({
      evidence: stale,
      scope: 'production',
      expectedCommit: 'abc123',
    });
    expect(checks.find((check) => check.id === 'release_commit')?.status).toBe('fail');
    expect(checks.find((check) => check.id === 'page_delivery')?.status).toBe('fail');
  });

  it('does not let an unapproved accepted status satisfy a gate', () => {
    const checks = evaluateReleaseEvidence({
      evidence: evidence({
        gates: [
          {
            id: 'legal',
            required_for: ['production'],
            status: 'accepted',
            allow_accepted: false,
            owner: 'founder',
            reviewed_at: '2026-06-16T22:00:00Z',
            evidence: ['Someone said it was okay'],
          },
        ],
      }),
      scope: 'production',
      expectedCommit: 'abc123',
    });
    expect(checks.find((check) => check.id === 'legal')?.status).toBe('fail');
  });

  it('requires the separate operating-history gate for an enterprise claim', () => {
    const checks = evaluateReleaseEvidence({
      evidence: evidence(),
      scope: 'enterprise_claim',
      expectedCommit: 'abc123',
    });
    expect(checks.find((check) => check.id === 'thirty_days')?.status).toBe('fail');
  });
});
