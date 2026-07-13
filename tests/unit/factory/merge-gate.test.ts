// Unit tests for the fail-closed SoD merge gate (plan 06 Phase 4; WSF §1/§2/§7.3).
// Pure logic, no git/network/DB.
//
// decideMerge denies unless EVERY condition is affirmatively satisfied. Covers:
// missing manifest, digest mismatch, a failed hermetic gate, self-approval, an
// agent approver, a consequential module with one approval; ALLOWS a T0 module
// with green gates + one enrolled-human approver and a consequential module with
// two DISTINCT enrolled-human approvers; and proves two approvals from the SAME
// human count as one.

import { describe, expect, it } from 'vitest';
import {
  type FactorySodManifest,
  computeManifestDigest,
} from '../../../src/factory/evidence-manifest.js';
import type { HumanRoster } from '../../../src/factory/identity.js';
import { decideMerge } from '../../../src/factory/merge-gate.js';

const ALICE = 'alice@example.com';
const ALICE_ALT = 'alice@personal.example'; // second enrolled email for the SAME human
const BOB = 'bob@example.com';
const IMPLEMENTER = 'claude-bot@anthropic.com'; // an agent implements
const VERIFIER = 'codex@openai.com'; // an agent / the gates verify

const ROSTER: HumanRoster = {
  humans: [
    { id: 'alice', displayName: 'Alice', emails: [ALICE, ALICE_ALT] },
    { id: 'bob', displayName: 'Bob', emails: [BOB] },
  ],
  denylist: ['claude*', 'codex*', 'gemini*', '*bot', '*[bot]'],
  builtinAgentDenylist: ['noreply@anthropic.com'],
};

const GREEN_GATES: FactorySodManifest['gates'] = [
  { id: 'check-additive-only', status: 'passed', detail: '0 violations' },
  { id: 'validate-manifest', status: 'passed', detail: 'valid' },
  { id: 'tests', status: 'passed', detail: 'green' },
  { id: 'build', status: 'passed', detail: 'clean' },
];

function manifest(overrides: Partial<FactorySodManifest> = {}): FactorySodManifest {
  return {
    schemaVersion: 1,
    submissionId: 'sub_1',
    moduleId: 'acme.scheduling',
    specDigest: 'a'.repeat(64),
    moduleTier: 'T0',
    declaredActionCategories: [],
    gates: GREEN_GATES,
    implementer: IMPLEMENTER,
    verifier: VERIFIER,
    approvers: [ALICE],
    revision: 0,
    previousDigest: null,
    ...overrides,
  };
}

// Build the (manifest, matching digest) pair a happy path needs.
function withDigest(m: FactorySodManifest): {
  manifest: FactorySodManifest;
  claimedDigest: string;
} {
  return { manifest: m, claimedDigest: computeManifestDigest(m) };
}

describe('decideMerge — ALLOW paths', () => {
  it('ALLOWS a T0 module with green gates + one enrolled-human approver', () => {
    const { manifest: m, claimedDigest } = withDigest(manifest());
    const decision = decideMerge({ manifest: m, claimedDigest, roster: ROSTER });
    expect(decision.allowed).toBe(true);
    expect(decision.reasons).toHaveLength(0);
    expect(decision.requiredApprovers).toBe(1);
    expect(decision.approverCount).toBe(1);
  });

  it('ALLOWS a consequential (T2) module with two DISTINCT enrolled-human approvers', () => {
    const m = manifest({ moduleTier: 'T2', approvers: [ALICE, BOB] });
    const { claimedDigest } = withDigest(m);
    const decision = decideMerge({ manifest: m, claimedDigest, roster: ROSTER });
    expect(decision.allowed).toBe(true);
    expect(decision.requiredApprovers).toBe(2);
    expect(decision.approverCount).toBe(2);
  });

  it('ALLOWS a restricted-category module (tier T0) with two distinct human approvers', () => {
    const m = manifest({ declaredActionCategories: ['restricted'], approvers: [ALICE, BOB] });
    const { claimedDigest } = withDigest(m);
    const decision = decideMerge({ manifest: m, claimedDigest, roster: ROSTER });
    expect(decision.allowed).toBe(true);
    expect(decision.requiredApprovers).toBe(2);
  });
});

describe('decideMerge — DENY paths (fail-closed)', () => {
  it('DENIES when the manifest is missing', () => {
    const decision = decideMerge({ manifest: null, claimedDigest: 'x', roster: ROSTER });
    expect(decision.allowed).toBe(false);
    expect(decision.reasons).toContain('sod-manifest-missing');
  });

  it('DENIES on a digest mismatch (tamper)', () => {
    const m = manifest();
    const tampered = manifest({ approvers: [ALICE, BOB] }); // different content
    const staleDigest = computeManifestDigest(m);
    const decision = decideMerge({
      manifest: tampered,
      claimedDigest: staleDigest,
      roster: ROSTER,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reasons).toContain('sod-digest-mismatch');
  });

  it('DENIES when the claimed digest is absent', () => {
    const decision = decideMerge({ manifest: manifest(), claimedDigest: null, roster: ROSTER });
    expect(decision.allowed).toBe(false);
    expect(decision.reasons).toContain('sod-digest-absent');
  });

  it('DENIES on a failed hermetic gate', () => {
    const m = manifest({
      gates: [
        { id: 'check-additive-only', status: 'passed', detail: 'ok' },
        { id: 'validate-manifest', status: 'passed', detail: 'ok' },
        { id: 'tests', status: 'failed', detail: '1 failed' },
        { id: 'build', status: 'passed', detail: 'ok' },
      ],
    });
    const { claimedDigest } = withDigest(m);
    const decision = decideMerge({ manifest: m, claimedDigest, roster: ROSTER });
    expect(decision.allowed).toBe(false);
    expect(decision.reasons).toContain('hermetic-gate-failed:tests');
  });

  it('DENIES on a missing hermetic gate', () => {
    const m = manifest({
      gates: [
        { id: 'check-additive-only', status: 'passed', detail: 'ok' },
        { id: 'validate-manifest', status: 'passed', detail: 'ok' },
        { id: 'tests', status: 'passed', detail: 'ok' },
        // build gate omitted
      ],
    });
    const { claimedDigest } = withDigest(m);
    const decision = decideMerge({ manifest: m, claimedDigest, roster: ROSTER });
    expect(decision.allowed).toBe(false);
    expect(decision.reasons).toContain('hermetic-gate-missing:build');
  });

  it('DENIES self-approval (implementer == approver)', () => {
    const m = manifest({ implementer: ALICE, approvers: [ALICE] });
    const { claimedDigest } = withDigest(m);
    const decision = decideMerge({ manifest: m, claimedDigest, roster: ROSTER });
    expect(decision.allowed).toBe(false);
    expect(decision.reasons.some((r) => r.startsWith('implementer-equals-approver'))).toBe(true);
  });

  it('DENIES an agent approver (DENY-wins, never enrolled)', () => {
    const m = manifest({ approvers: ['gemini-agent@google.com'] });
    const { claimedDigest } = withDigest(m);
    const decision = decideMerge({ manifest: m, claimedDigest, roster: ROSTER });
    expect(decision.allowed).toBe(false);
    expect(decision.reasons.some((r) => r.startsWith('approver-is-agent'))).toBe(true);
    expect(decision.approverCount).toBe(0);
  });

  it('DENIES a consequential module (T2) with only a single approval', () => {
    const m = manifest({ moduleTier: 'T2', approvers: [ALICE] });
    const { claimedDigest } = withDigest(m);
    const decision = decideMerge({ manifest: m, claimedDigest, roster: ROSTER });
    expect(decision.allowed).toBe(false);
    expect(decision.requiredApprovers).toBe(2);
    expect(decision.approverCount).toBe(1);
    expect(decision.reasons.some((r) => r.startsWith('insufficient-approvers'))).toBe(true);
  });

  it('DENIES a restricted-category module with a single approval', () => {
    const m = manifest({ declaredActionCategories: ['financial'], approvers: [ALICE] });
    const { claimedDigest } = withDigest(m);
    const decision = decideMerge({ manifest: m, claimedDigest, roster: ROSTER });
    expect(decision.allowed).toBe(false);
    expect(decision.requiredApprovers).toBe(2);
  });
});

describe('decideMerge — approver distinctness', () => {
  it('counts two approvals from the SAME human (two emails) as ONE', () => {
    // A consequential module needs 2 distinct humans; Alice approving via BOTH
    // her enrolled emails is still ONE human, so this is DENIED.
    const m = manifest({ moduleTier: 'T2', approvers: [ALICE, ALICE_ALT] });
    const { claimedDigest } = withDigest(m);
    const decision = decideMerge({ manifest: m, claimedDigest, roster: ROSTER });
    expect(decision.allowed).toBe(false);
    expect(decision.approverCount).toBe(1);
    expect(decision.reasons.some((r) => r.startsWith('insufficient-approvers'))).toBe(true);
  });

  it('duplicate approvals from the same human do not satisfy a T0 twice-over, but DO allow (need 1)', () => {
    const m = manifest({ approvers: [ALICE, ALICE_ALT] });
    const { claimedDigest } = withDigest(m);
    const decision = decideMerge({ manifest: m, claimedDigest, roster: ROSTER });
    expect(decision.allowed).toBe(true);
    expect(decision.approverCount).toBe(1);
  });
});
