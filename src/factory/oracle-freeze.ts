// Freeze + bind the spec-frozen acceptance ORACLE (plan 06 Phase 2;
// SOFTWARE-FACTORY.md §"the gate keys on oracle adequacy, not blast radius").
//
// This is the IMPURE EDGE that composes the pure oracle core (src/factory/
// oracle.ts — generate + measure + digest) with persistence, kept deliberately
// separate from the pure logic so the oracle model stays hermetically testable
// (the same adapter-seam philosophy as factory_core: the target-agnostic core is
// pure; the I/O lives at the seam).
//
//   freezeOracleForSubmission  — load the SIGNED head spec version from
//       factory_spec_versions (the immutable, human-agreed PRD + architecture),
//       generate the oracle FROM THAT SPEC ONLY (never the implementation),
//       measure adequacy, and persist it (idempotent per spec digest). This is
//       the "frozen from the signed spec before implementation is inspected"
//       step. It reads NO code — its only input is the locked spec — which is
//       what makes the oracle independent of the eventual implementation.
//
//   loadOracleGateInput        — re-derive the merge-gate's oracle-adequacy
//       input from the PERSISTED frozen oracle (re-measure from the stored
//       artifact, never trust a stored boolean), bound to a spec digest. The
//       merge gate binds this against the SoD manifest so a different oracle
//       cannot be substituted for the one the module was built against.
//
// Module boundary: factory/ imports domain/ + persistence/ + its own siblings;
// never agents/ or web/. This composes the oracle core with two persistence
// modules (spec versions in, oracle out).

import type { TenantId } from '../domain/types.js';
import {
  type FactoryOracleRecord,
  getLatestOracle,
  getOracleBySpecDigest,
  recordOracle,
} from '../persistence/factory-oracles.js';
import { getLatestSpecVersion } from '../persistence/factory-spec-versions.js';
import type { FactorySubmissionId } from '../persistence/factory-submissions.js';
import type { OracleGateInput } from './merge-gate.js';
import {
  type FactoryOracle,
  type OracleAdequacyResult,
  computeOracleDigest,
  generateOracle,
  measureAdequacy,
  toOracleGateFields,
} from './oracle.js';

export class OracleFreezeError extends Error {
  constructor(
    readonly code: 'no-locked-spec' | 'spec-digest-drift',
    message: string,
  ) {
    super(message);
    this.name = 'OracleFreezeError';
  }
}

export interface FrozenOracle {
  readonly oracle: FactoryOracle;
  readonly adequacy: OracleAdequacyResult;
  readonly oracleDigest: string;
  readonly specDigest: string;
  readonly record: FactoryOracleRecord;
}

// Freeze the acceptance oracle for a submission's HEAD (signed) spec version.
// The oracle is generated from the locked PRD + agreed architecture ONLY — the
// implementation is neither read nor available here — and persisted, bound to
// the spec digest. Idempotent: re-freezing the same signed spec returns the
// existing row (the content-address is stable). Throws when no spec is locked
// yet (you cannot freeze an oracle against nothing).
export async function freezeOracleForSubmission(args: {
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly actor: string;
}): Promise<FrozenOracle> {
  const { tenantId, submissionId, actor } = args;
  const head = await getLatestSpecVersion(tenantId, submissionId);
  if (!head) {
    throw new OracleFreezeError(
      'no-locked-spec',
      `freezeOracleForSubmission: submission ${submissionId} has no locked spec version to freeze an oracle from`,
    );
  }

  const oracle = generateOracle({ prd: head.prd, architecture: head.architecture });

  // Defense in depth: generateOracle stamps the oracle's specDigest by
  // re-hashing the spec, so it MUST equal the spec version's stored digest. A
  // mismatch means the persisted spec bytes drifted from their recorded digest —
  // fail closed rather than freeze an oracle bound to a wrong digest.
  if (oracle.specDigest !== head.digest) {
    throw new OracleFreezeError(
      'spec-digest-drift',
      `freezeOracleForSubmission: recomputed spec digest ${oracle.specDigest.slice(0, 12)}… != stored ${head.digest.slice(0, 12)}…`,
    );
  }

  const adequacy = measureAdequacy(oracle);
  const oracleDigest = computeOracleDigest(oracle);

  const record = await recordOracle(tenantId, {
    submissionId,
    specDigest: oracle.specDigest,
    oracleDigest,
    adequate: adequacy.adequate,
    totalSurfaces: adequacy.totalSurfaces,
    coveredSurfaces: adequacy.coveredSurfaces,
    uncoveredSurfaces: adequacy.uncoveredSurfaces,
    oracle,
    actor,
  });

  return { oracle, adequacy, oracleDigest, specDigest: oracle.specDigest, record };
}

// Re-derive the merge-gate oracle-adequacy input from the persisted frozen
// oracle bound to `specDigest` (the spec the module was built against — read
// from the SoD manifest). Re-measures adequacy from the STORED oracle artifact
// (never trusts the denormalized boolean) and recomputes the digest, so the
// gate acts on re-derived facts. Returns null when no oracle was frozen for that
// spec — which the gate treats as DENY (oracle-missing).
export async function loadOracleGateInput(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
  specDigest: string,
): Promise<OracleGateInput | null> {
  const record = await getOracleBySpecDigest(tenantId, submissionId, specDigest);
  if (!record) return null;
  const adequacy = measureAdequacy(record.oracle);
  return toOracleGateFields(record.oracle, adequacy);
}

// The most-recently-frozen oracle for a submission (any spec version), or null —
// the review surface / a caller that has not yet resolved the manifest reads
// this. Re-derives adequacy from the stored artifact.
export async function latestOracleGateInput(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<OracleGateInput | null> {
  const record = await getLatestOracle(tenantId, submissionId);
  if (!record) return null;
  const adequacy = measureAdequacy(record.oracle);
  return toOracleGateFields(record.oracle, adequacy);
}
