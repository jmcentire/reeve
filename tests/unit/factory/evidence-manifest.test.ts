// Unit tests for the content-addressed SoD manifest (plan 06 Phase 2; WSF §7.3).
// Pure logic, no git/network/DB.
//
// Asserts the tamper-evidence contract: the digest is deterministic and
// canonical (reordering object fields yields the SAME digest), and any value
// tamper (implementer, approver, gate status, tier, spec digest) yields a
// DIFFERENT digest so verifyManifestDigest returns false.

import { describe, expect, it } from 'vitest';
import {
  type FactorySodManifest,
  FactorySodManifestError,
  computeManifestDigest,
  parseFactorySodManifest,
  verifyManifestDigest,
} from '../../../src/factory/evidence-manifest.js';

function manifest(overrides: Partial<FactorySodManifest> = {}): FactorySodManifest {
  return {
    schemaVersion: 1,
    submissionId: 'sub_123',
    moduleId: 'acme.scheduling',
    specDigest: 'a'.repeat(64),
    moduleTier: 'T0',
    declaredActionCategories: [],
    gates: [
      { id: 'check-additive-only', status: 'passed', detail: '0 violations' },
      { id: 'validate-manifest', status: 'passed', detail: 'valid' },
      { id: 'tests', status: 'passed', detail: '12 passed' },
      { id: 'build', status: 'passed', detail: 'tsc clean' },
    ],
    implementer: 'claude-bot@anthropic.com',
    verifier: 'codex@openai.com',
    approvers: ['jane.dev@example.com'],
    ...overrides,
  };
}

describe('computeManifestDigest — determinism + canonicalization', () => {
  it('is deterministic for the same manifest', () => {
    expect(computeManifestDigest(manifest())).toBe(computeManifestDigest(manifest()));
  });

  it('is a 64-char hex sha256', () => {
    expect(computeManifestDigest(manifest())).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is invariant to OBJECT FIELD ORDER (canonical key sort)', () => {
    const canonical = manifest();
    // Same fields, constructed in a different (reversed-ish) order.
    const reordered: FactorySodManifest = {
      approvers: canonical.approvers,
      verifier: canonical.verifier,
      implementer: canonical.implementer,
      gates: canonical.gates,
      declaredActionCategories: canonical.declaredActionCategories,
      moduleTier: canonical.moduleTier,
      specDigest: canonical.specDigest,
      moduleId: canonical.moduleId,
      submissionId: canonical.submissionId,
      schemaVersion: canonical.schemaVersion,
    };
    expect(computeManifestDigest(reordered)).toBe(computeManifestDigest(canonical));
  });
});

describe('verifyManifestDigest — tamper evidence', () => {
  it('accepts the digest of an untampered manifest', () => {
    const m = manifest();
    expect(verifyManifestDigest(m, computeManifestDigest(m))).toBe(true);
  });

  it('rejects a claimed digest of the wrong length', () => {
    expect(verifyManifestDigest(manifest(), 'deadbeef')).toBe(false);
  });

  const tampers: ReadonlyArray<{
    readonly name: string;
    readonly patch: Partial<FactorySodManifest>;
  }> = [
    { name: 'implementer swapped', patch: { implementer: 'someone-else@example.com' } },
    { name: 'approver swapped', patch: { approvers: ['mallory@example.com'] } },
    { name: 'verifier swapped', patch: { verifier: 'other@example.com' } },
    { name: 'tier escalated', patch: { moduleTier: 'T2' } },
    { name: 'spec digest changed', patch: { specDigest: 'b'.repeat(64) } },
    { name: 'submission id changed', patch: { submissionId: 'sub_999' } },
    {
      name: 'gate flipped to failed',
      patch: {
        gates: [
          { id: 'check-additive-only', status: 'passed', detail: '0 violations' },
          { id: 'validate-manifest', status: 'passed', detail: 'valid' },
          { id: 'tests', status: 'failed', detail: '1 failed' },
          { id: 'build', status: 'passed', detail: 'tsc clean' },
        ],
      },
    },
    { name: 'action category added', patch: { declaredActionCategories: ['financial'] } },
  ];

  for (const { name, patch } of tampers) {
    it(`detects tamper: ${name}`, () => {
      const original = manifest();
      const digest = computeManifestDigest(original);
      const tampered = manifest(patch);
      // The digest of the original does NOT verify against the tampered manifest.
      expect(verifyManifestDigest(tampered, digest)).toBe(false);
    });
  }
});

describe('parseFactorySodManifest — zod validation', () => {
  it('parses a well-formed manifest', () => {
    const parsed = parseFactorySodManifest(JSON.parse(JSON.stringify(manifest())));
    expect(parsed.moduleId).toBe('acme.scheduling');
  });

  it('throws a typed FactorySodManifestError on a malformed manifest', () => {
    expect(() => parseFactorySodManifest({ schemaVersion: 2 })).toThrow(FactorySodManifestError);
  });

  it('a parsed manifest round-trips to the same digest as the typed object', () => {
    const typed = manifest();
    const parsed = parseFactorySodManifest(JSON.parse(JSON.stringify(typed)));
    expect(computeManifestDigest(parsed)).toBe(computeManifestDigest(typed));
  });
});
