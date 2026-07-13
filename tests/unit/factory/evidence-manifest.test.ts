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
  appendApprovalToManifest,
  computeManifestDigest,
  createGenesisManifest,
  parseFactorySodManifest,
  verifyManifestDigest,
} from '../../../src/factory/evidence-manifest.js';

function manifest(overrides: Partial<FactorySodManifest> = {}): FactorySodManifest {
  return {
    schemaVersion: 1,
    submissionId: 'sub_123',
    moduleId: 'acme.scheduling',
    specDigest: 'a'.repeat(64),
    oracleDigest: 'c'.repeat(64),
    oracleAdequate: true,
    oracleUncoveredSurfaces: [],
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
    revision: 0,
    previousDigest: null,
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
      previousDigest: canonical.previousDigest,
      revision: canonical.revision,
      approvers: canonical.approvers,
      verifier: canonical.verifier,
      implementer: canonical.implementer,
      gates: canonical.gates,
      declaredActionCategories: canonical.declaredActionCategories,
      moduleTier: canonical.moduleTier,
      oracleUncoveredSurfaces: canonical.oracleUncoveredSurfaces,
      oracleAdequate: canonical.oracleAdequate,
      oracleDigest: canonical.oracleDigest,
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
    { name: 'oracle digest changed', patch: { oracleDigest: 'd'.repeat(64) } },
    { name: 'oracle adequacy flipped', patch: { oracleAdequate: false } },
    {
      name: 'oracle uncovered surfaces added',
      patch: { oracleUncoveredSurfaces: ['integration:stripe'] },
    },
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

describe('createGenesisManifest', () => {
  it('produces revision 0 with no approvers and a null previousDigest', () => {
    const g = createGenesisManifest({
      submissionId: 'sub_1',
      moduleId: 'acme.scheduling',
      specDigest: 'a'.repeat(64),
      oracleDigest: 'c'.repeat(64),
      oracleAdequate: true,
      oracleUncoveredSurfaces: [],
      moduleTier: 'T0',
      declaredActionCategories: [],
      gates: [{ id: 'tests', status: 'passed', detail: 'green' }],
      implementer: 'bot@agents.example',
      verifier: 'gates@agents.example',
    });
    expect(g.revision).toBe(0);
    expect(g.previousDigest).toBeNull();
    expect(g.approvers).toHaveLength(0);
  });
});

describe('appendApprovalToManifest — the hash-chain', () => {
  const genesis = (): FactorySodManifest =>
    createGenesisManifest({
      submissionId: 'sub_1',
      moduleId: 'acme.scheduling',
      specDigest: 'a'.repeat(64),
      oracleDigest: 'c'.repeat(64),
      oracleAdequate: true,
      oracleUncoveredSurfaces: [],
      moduleTier: 'T0',
      declaredActionCategories: [],
      gates: [{ id: 'tests', status: 'passed', detail: 'green' }],
      implementer: 'bot@agents.example',
      verifier: 'gates@agents.example',
    });

  it('links revision N to the digest of revision N-1 (tamper-evident chain)', () => {
    const g = genesis();
    const gDigest = computeManifestDigest(g);
    const r1 = appendApprovalToManifest(g, 'alice@example.com');
    expect(r1.revision).toBe(1);
    expect(r1.previousDigest).toBe(gDigest);
    expect(r1.approvers).toEqual(['alice@example.com']);

    const r1Digest = computeManifestDigest(r1);
    const r2 = appendApprovalToManifest(r1, 'bob@example.com');
    expect(r2.revision).toBe(2);
    expect(r2.previousDigest).toBe(r1Digest);
    expect(r2.approvers).toEqual(['alice@example.com', 'bob@example.com']);
  });

  it('does not mutate the prior revision', () => {
    const g = genesis();
    const before = computeManifestDigest(g);
    appendApprovalToManifest(g, 'alice@example.com');
    expect(computeManifestDigest(g)).toBe(before);
    expect(g.approvers).toHaveLength(0);
  });

  it('rewriting an earlier revision breaks every later previousDigest link', () => {
    const g = genesis();
    const r1 = appendApprovalToManifest(g, 'alice@example.com');
    // A tampered genesis (different tier) yields a different digest, so r1's
    // recorded previousDigest no longer matches the recomputed genesis digest.
    const tamperedGenesis: FactorySodManifest = { ...g, moduleTier: 'T2' };
    expect(r1.previousDigest).not.toBe(computeManifestDigest(tamperedGenesis));
  });
});
