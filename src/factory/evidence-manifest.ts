// Content-addressed Segregation-of-Duties (SoD) manifest for the software
// factory (plan 06 Phase 2 item 3; WSF SOFTWARE-FACTORY-PLAYBOOK §7.3).
//
// The manifest is the TAMPER-EVIDENT record that the SAME artifact was verified
// and (later) approved: it binds a submission/module to its spec digest, the
// hermetic gate outcomes, the module's effective tier, and the implementer /
// verifier / approver identities. `computeManifestDigest` produces a sha256 over
// a CANONICAL serialization (object keys sorted at every level, exactly like
// persistence/event-chain.ts `canonicalJson`) so that reordering fields cannot
// change the digest, while any VALUE change does. `verifyManifestDigest` is the
// tamper check the merge gate runs: any field mutation → digest mismatch → deny.
//
// This is a SIBLING to ops/release-evidence.json, NOT an overload of it. Release
// evidence gates the whole-repo production release (deployed pager receipts,
// legal sign-off, operating history); this manifest gates ONE factory-produced
// module PR through the SoD invariant. They share the zod-validated gate-manifest
// SHAPE (mirrors gateSchema in ops/scripts/check-release-evidence.ts) but carry
// different facts and must not be conflated.
//
// PURE + hermetic: this module imports only zod + node:crypto (+ a type-only
// PluginTier for tier lockstep), so the digest logic is testable without git,
// network, or a database. The canonical serializer is re-implemented locally
// (rather than importing persistence/event-chain.ts) precisely to keep the pg
// import graph out of this pure leaf.

import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { PluginTier } from '../plugins/manifest.js';

// ── shape ────────────────────────────────────────────────────────────────────

// The hermetic gates whose GREEN outcome the merge gate requires. These are the
// mechanical, reproducible checks that stand in for a second reviewer on a T0
// module — they refute incorrectness without a human. All four must be present
// and passed (see merge-gate.ts REQUIRED_SOD_GATE_IDS).
export type FactorySodGateId = 'check-additive-only' | 'validate-manifest' | 'tests' | 'build';

export const REQUIRED_SOD_GATE_IDS: readonly FactorySodGateId[] = [
  'check-additive-only',
  'validate-manifest',
  'tests',
  'build',
];

export type FactorySodGateStatus = 'passed' | 'failed';

export interface FactorySodGate {
  readonly id: FactorySodGateId;
  readonly status: FactorySodGateStatus;
  // Human-readable evidence for the outcome (e.g. '810 passed', 'tsc clean').
  readonly detail: string;
}

// The content-addressed SoD manifest. Every field is part of the digest; there
// is deliberately NO self-referential digest field on the manifest — the digest
// is computed over the whole object and carried alongside it (see the merge
// gate's `claimedDigest`), so the record cannot embed and thereby pre-image its
// own hash.
//
// HASH-CHAIN (plan 06 Phase 4 item 2; gap register 436f78136a9e "manifest ...
// not hash-chained"): the manifest is REVISIONED. Revision 0 is the genesis
// manifest produced at generation/verification time (no approvers,
// `previousDigest` null). Each recorded approval produces a NEW revision that
// appends the approver AND sets `previousDigest` to the digest of the revision
// it was built on (see `appendApprovalToManifest`). Because `previousDigest`
// is itself part of the digest, the revisions form a tamper-evident chain: you
// cannot rewrite an earlier revision without breaking every digest after it.
export interface FactorySodManifest {
  readonly schemaVersion: 1;
  // The intake submission this module was generated from.
  readonly submissionId: string;
  // The plugin id (namespace.name) of the generated module.
  readonly moduleId: string;
  // sha256 of the accepted, comprehensive spec the module was built against.
  readonly specDigest: string;
  // ORACLE BINDING (plan 06 Phase 2; reconciliation gap #2 — the gate must key
  // on oracle adequacy, not tier/category). The content-address of the
  // spec-frozen acceptance-test oracle (src/factory/oracle.ts), whether that
  // oracle COMPREHENDS every consequential surface the architecture disturbs,
  // and the named uncovered gaps. All three are part of the digest, so the
  // record of WHAT oracle proved the change is tamper-evident. The merge gate
  // re-derives adequacy from the persisted oracle and binds oracleDigest here —
  // an inadequate oracle DENIES regardless of tier/category.
  readonly oracleDigest: string;
  readonly oracleAdequate: boolean;
  // The uncovered surface ids (empty iff oracleAdequate). Recorded for the audit
  // trail so a denial's exact gaps survive in the manifest chain.
  readonly oracleUncoveredSurfaces: readonly string[];
  // The module's EFFECTIVE tier — already reflecting the plugin-manifest tier
  // auto-promotion (payment→T2, message-body/networked→T1). The merge gate reads
  // this to classify a module as consequential.
  readonly moduleTier: PluginTier;
  // Operator-authority action categories the module declares (e.g. 'restricted',
  // 'financial'). Any of these also makes the module consequential regardless of
  // tier. Empty for an inert module.
  readonly declaredActionCategories: readonly string[];
  // The hermetic gate outcomes captured at verification time.
  readonly gates: readonly FactorySodGate[];
  // The verified git author bound to the implementer role (an agent is allowed
  // here — agents implement).
  readonly implementer: string;
  // The verifier identity (an agent / the hermetic gates are allowed here).
  readonly verifier: string;
  // The filled approver slots: the identities that approved this exact artifact.
  // Each is checked against the human-only allowlist by the merge gate; an agent
  // can never satisfy a slot (DENY-wins in identity.ts). Adding an approver
  // changes the digest, so the manifest is content-addressed to this precise set
  // of implementer/verifier/approvers.
  readonly approvers: readonly string[];
  // Monotonic revision number. 0 = genesis (the generated/verified manifest,
  // before any human approval). Each recorded approval increments it.
  readonly revision: number;
  // The digest of the PRIOR revision, or null for the genesis (revision 0).
  // Part of the digest, so the revision chain is tamper-evident end to end.
  readonly previousDigest: string | null;
}

// ── typed error ──────────────────────────────────────────────────────────────

export class FactorySodManifestError extends Error {
  constructor(
    message: string,
    readonly issues: readonly string[] = [],
  ) {
    super(message);
    this.name = 'FactorySodManifestError';
  }
}

// ── canonical serialization + digest ─────────────────────────────────────────

// Canonical JSON: object keys sorted alphabetically at every level so the byte
// sequence is deterministic regardless of construction order. Intentionally
// identical in behavior to persistence/event-chain.ts `canonicalJson`; kept
// local so this pure module does not import the pg-backed persistence graph.
// Array element ORDER is preserved (a sequence is semantically meaningful);
// only OBJECT key order is normalized.
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${pairs.join(',')}}`;
}

// The canonical serialization the digest is taken over. Exported so a caller can
// audit exactly what bytes are hashed (tamper-evidence is only as trustworthy as
// the serialization being inspectable).
export function canonicalizeManifest(manifest: FactorySodManifest): string {
  return canonicalJson(manifest);
}

// sha256 (hex) over the canonical serialization. Deterministic: the same
// manifest — in ANY field order — yields the same digest; any value change
// yields a different one.
export function computeManifestDigest(manifest: FactorySodManifest): string {
  return createHash('sha256').update(canonicalizeManifest(manifest)).digest('hex');
}

// Tamper check: recompute the digest and compare (constant-time) to the claimed
// one. Any single field mutation — a flipped gate status, a swapped approver, a
// changed tier — makes the recomputed digest differ, so this returns false.
export function verifyManifestDigest(manifest: FactorySodManifest, claimedDigest: string): boolean {
  const actual = computeManifestDigest(manifest);
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(claimedDigest, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

// ── revision builders (pure; the hash-chain) ─────────────────────────────────

export interface GenesisManifestArgs {
  readonly submissionId: string;
  readonly moduleId: string;
  readonly specDigest: string;
  // The oracle binding captured at generation/verification time — the frozen
  // oracle's content-address + whether it comprehends every consequential
  // surface + the named uncovered gaps.
  readonly oracleDigest: string;
  readonly oracleAdequate: boolean;
  readonly oracleUncoveredSurfaces: readonly string[];
  readonly moduleTier: PluginTier;
  readonly declaredActionCategories: readonly string[];
  readonly gates: readonly FactorySodGate[];
  // The implementer / verifier identities captured at generation time. An agent
  // may implement and the hermetic gates may verify (identity.ts constrains only
  // the APPROVER); these are recorded facts, not enforced to be human.
  readonly implementer: string;
  readonly verifier: string;
}

// Build the GENESIS manifest (revision 0): the generated + verified module,
// with NO approvers and `previousDigest` null. This is what the review surface
// reads to show gate outcomes, and the root of the approval hash-chain. Pure.
export function createGenesisManifest(args: GenesisManifestArgs): FactorySodManifest {
  return {
    schemaVersion: 1,
    submissionId: args.submissionId,
    moduleId: args.moduleId,
    specDigest: args.specDigest,
    oracleDigest: args.oracleDigest,
    oracleAdequate: args.oracleAdequate,
    oracleUncoveredSurfaces: [...args.oracleUncoveredSurfaces],
    moduleTier: args.moduleTier,
    declaredActionCategories: [...args.declaredActionCategories],
    gates: [...args.gates],
    implementer: args.implementer,
    verifier: args.verifier,
    approvers: [],
    revision: 0,
    previousDigest: null,
  };
}

// Append a recorded approval, producing the NEXT revision. The new revision
// carries the approver appended to `approvers`, an incremented `revision`, and
// `previousDigest` set to the digest of the revision it was built on — so the
// chain is tamper-evident. Pure: it neither resolves the approver's enrollment
// (identity.ts does that at record time) nor mutates its input.
export function appendApprovalToManifest(
  prior: FactorySodManifest,
  approverIdentity: string,
): FactorySodManifest {
  return {
    ...prior,
    approvers: [...prior.approvers, approverIdentity],
    revision: prior.revision + 1,
    previousDigest: computeManifestDigest(prior),
  };
}

// ── zod validation (mirrors gateSchema in check-release-evidence.ts) ─────────

const sodGateSchema = z.object({
  id: z.enum(['check-additive-only', 'validate-manifest', 'tests', 'build']),
  status: z.enum(['passed', 'failed']),
  detail: z.string(),
});

const factorySodManifestSchema = z.object({
  schemaVersion: z.literal(1),
  submissionId: z.string().min(1),
  moduleId: z.string().min(1),
  specDigest: z.string().min(1),
  oracleDigest: z.string().min(1),
  oracleAdequate: z.boolean(),
  oracleUncoveredSurfaces: z.array(z.string().min(1)),
  moduleTier: z.enum(['T0', 'T1', 'T2']),
  declaredActionCategories: z.array(z.string().min(1)),
  gates: z.array(sodGateSchema).min(1),
  implementer: z.string().min(1),
  verifier: z.string().min(1),
  approvers: z.array(z.string().min(1)),
  revision: z.number().int().min(0),
  previousDigest: z.string().min(1).nullable(),
});

// Parse + validate a JSON-derived unknown into a FactorySodManifest, or throw a
// typed FactorySodManifestError (never a bare zod throw).
export function parseFactorySodManifest(raw: unknown): FactorySodManifest {
  const parsed = factorySodManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new FactorySodManifestError('invalid factory SoD manifest', issues);
  }
  return parsed.data;
}
