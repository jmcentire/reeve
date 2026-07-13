// Software-factory Phase 4 — approval recording + gated merge execution
// (plan 06 Phase 4 items 2-3; founder direction / merge-policy 28affc60f6e2).
//
// THIS IS THE MODULE THAT WIRES decideMerge (src/factory/merge-gate.ts) — the
// pure, correct, default-deny decision function that until now had ZERO callers.
// "A control specified is not a control running": here the control runs.
//
//   recordSubmitterApproval  — the human (the SUBMITTER) approves. The approver
//       is resolved through identity.ts (DENY-wins: an agent identity can never
//       approve); the SoD triad is re-checked; the approval is appended as a NEW
//       manifest revision (hash-chained to the digest it reviewed).
//   requestChanges           — the submitter asks for changes; the submission
//       transitions to `changes_requested` with the feedback recorded (the
//       thread is not lost — it re-routes to regeneration).
//   executePromotion         — consults decideMerge with the REAL inputs
//       (stored manifest + its digest + the tenant approver roster). On ALLOW it
//       promotes (status → merged + a recorded promotion event carrying the
//       manifest digest). On DENY it REFUSES, records the reasons, and NEVER
//       promotes. Fail-closed.
//
// AUTO-MERGE (per-submission toggle, default OFF). This module does NOT read the
// toggle — the web route does, and calls executePromotion automatically after an
// approval when the toggle is ON, or only on an explicit promote action when it
// is OFF. So the two behaviors compose from the same fail-closed primitive.
//
// GIT-MERGE / CI-CD SEAM (honest residual risk): the actual git merge + entry
// into the CI/CD pipeline is a RECORDED NO-OP here (module code-generation,
// plan 06 Phase 2, is not built). The DECISION PATH is fully real and
// fail-closed; `factory_module_promoted` records that the module is
// promotion-eligible and would enter CI/CD. Named in the returned result.
//
// Module boundary: factory/ imports domain/persistence and its own siblings;
// never web/. It is the only layer allowed to compose the persistence write
// path with identity.ts + the pure merge gate.

import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { appendEvent } from '../persistence/events.js';
import {
  getLatestManifest,
  recordApprovalRevision,
  recordGenesisManifest,
} from '../persistence/factory-module-manifests.js';
import {
  type FactorySubmissionId,
  type FactorySubmissionRecord,
  countReviews,
  getSubmission,
  recordReview,
  transitionStatus,
} from '../persistence/factory-submissions.js';
import type { PluginTier } from '../plugins/manifest.js';
import { buildTenantApproverRoster } from './approver-roster.js';
import {
  type FactorySodGate,
  type FactorySodManifest,
  appendApprovalToManifest,
  computeManifestDigest,
  createGenesisManifest,
  verifyManifestDigest,
} from './evidence-manifest.js';
import {
  type HumanRoster,
  type SegregationViolation,
  buildSegregationPolicy,
  normalizeEmail,
  resolveEnrolledHuman,
} from './identity.js';
import { type MergeDecision, decideMerge } from './merge-gate.js';
import { loadOracleGateInput } from './oracle-freeze.js';

// Default implementer / verifier identities for a genesis manifest when the
// generation step (plan 06 Phase 2, unbuilt) does not supply them. An agent
// implements (matches the `*bot` denylist); the hermetic gates verify. Neither
// is an enrolled tenant operator, so neither can collide with an approver.
export const FACTORY_IMPLEMENTER_IDENTITY = 'reeve-factory-bot@agents.reeve.internal';
export const FACTORY_VERIFIER_IDENTITY = 'reeve-hermetic-gates@agents.reeve.internal';

// ── generation seam (records the genesis manifest) ───────────────────────────

export interface RecordGeneratedModuleArgs {
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly moduleId: string;
  // sha256 of the accepted comprehensive spec the module was built against.
  readonly specDigest: string;
  // ORACLE BINDING (reconciliation gap #2). The content-address of the
  // spec-frozen acceptance oracle + whether it comprehends every consequential
  // surface + the named uncovered gaps. Supplied here as RECORDED FACTS (like
  // `gates`) — this module never fabricates them. They are recorded into the
  // genesis manifest for audit; the merge gate independently RE-DERIVES adequacy
  // from the persisted frozen oracle (freezeOracleForSubmission) and binds
  // oracleDigest, so a fabricated binding that names no persisted oracle — or
  // names one whose digest/adequacy differs — is caught at merge time.
  readonly oracleDigest: string;
  readonly oracleAdequate: boolean;
  readonly oracleUncoveredSurfaces: readonly string[];
  readonly moduleTier: PluginTier;
  readonly declaredActionCategories: readonly string[];
  // The hermetic gate outcomes captured by the (future) Phase-2 generation run.
  // Supplied here as recorded facts — this module never fabricates them.
  readonly gates: readonly FactorySodGate[];
  readonly implementer?: string;
  readonly verifier?: string;
  readonly actor: string;
}

// SEAM (plan 06 Phase 2, unbuilt): the module-generation run calls this after it
// has produced the module and run the hermetic gates, to record the GENESIS
// manifest (revision 0) that the review surface renders and the merge gate reads.
// Idempotent: if a genesis already exists it is returned unchanged (the
// UNIQUE(tenant, submission, revision 0) constraint also enforces this).
export async function recordGeneratedModuleManifest(
  args: RecordGeneratedModuleArgs,
): Promise<{ readonly manifest: FactorySodManifest; readonly digest: string }> {
  const existing = await getLatestManifest(args.tenantId, args.submissionId);
  if (existing) {
    return { manifest: existing.manifest, digest: existing.digest };
  }
  const manifest = createGenesisManifest({
    submissionId: args.submissionId,
    moduleId: args.moduleId,
    specDigest: args.specDigest,
    oracleDigest: args.oracleDigest,
    oracleAdequate: args.oracleAdequate,
    oracleUncoveredSurfaces: args.oracleUncoveredSurfaces,
    moduleTier: args.moduleTier,
    declaredActionCategories: args.declaredActionCategories,
    gates: args.gates,
    implementer: args.implementer ?? FACTORY_IMPLEMENTER_IDENTITY,
    verifier: args.verifier ?? FACTORY_VERIFIER_IDENTITY,
  });
  const digest = computeManifestDigest(manifest);
  const recorded = await recordGenesisManifest(args.tenantId, {
    submissionId: args.submissionId,
    moduleId: args.moduleId,
    manifest,
    digest,
    actor: args.actor,
  });
  return { manifest: recorded.manifest, digest: recorded.digest };
}

// ── typed errors (no bare throws cross this boundary) ────────────────────────

export type FactoryApprovalErrorCode =
  | 'no-genesis-manifest'
  | 'manifest-digest-mismatch'
  | 'approver-rejected'
  | 'already-approved'
  | 'submission-not-found';

export class FactoryApprovalError extends Error {
  constructor(
    readonly code: FactoryApprovalErrorCode,
    message: string,
    readonly violations: readonly SegregationViolation[] = [],
  ) {
    super(message);
    this.name = 'FactoryApprovalError';
  }
}

// ── approval recording ───────────────────────────────────────────────────────

export interface RecordApprovalArgs {
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  // The identity the SUBMITTER approves as (their operator email). Resolved
  // through identity.ts against the tenant approver roster (DENY-wins).
  readonly approverIdentity: string;
  readonly actor: string;
  // Injectable roster (tests / a future core-approval context). Defaults to the
  // per-tenant operator roster + committed agent denylists.
  readonly roster?: HumanRoster;
  // The manifest digest the approver actually reviewed (the head digest rendered
  // on the review page). When present, it MUST equal the current head digest —
  // otherwise the module changed since the approver looked at it, and the
  // approval is refused (closes the review→approve TOCTOU). Optional so a
  // programmatic caller may omit it.
  readonly reviewedDigest?: string | undefined;
}

export interface RecordedApproval {
  readonly manifest: FactorySodManifest;
  readonly digest: string;
  readonly revision: number;
  readonly approverHumanId: string;
}

// Record the submitter's approval as a new hash-chained manifest revision, then
// transition the submission to `approved`. Fail-closed: rejects a missing
// manifest, a tampered manifest digest, an agent / unenrolled approver, an SoD
// violation, or a duplicate approval by an already-counted human.
export async function recordSubmitterApproval(args: RecordApprovalArgs): Promise<RecordedApproval> {
  const { tenantId, submissionId, approverIdentity, actor } = args;

  const submission = await getSubmission(tenantId, submissionId);
  if (!submission) {
    throw new FactoryApprovalError(
      'submission-not-found',
      `approval: submission ${submissionId} not found in tenant ${tenantId}`,
    );
  }

  const head = await getLatestManifest(tenantId, submissionId);
  if (!head) {
    throw new FactoryApprovalError(
      'no-genesis-manifest',
      `approval: submission ${submissionId} has no generated module manifest to approve`,
    );
  }

  // Tamper check on the read-back BEFORE building the next revision — the stored
  // digest must match the stored manifest, or the chain is compromised.
  if (!verifyManifestDigest(head.manifest, head.digest)) {
    throw new FactoryApprovalError(
      'manifest-digest-mismatch',
      `approval: stored manifest digest does not match its content (submission ${submissionId})`,
    );
  }

  // TOCTOU close: if the approver named the digest they reviewed, it MUST still
  // be the head. If the module was regenerated between the review page render
  // and this POST, the digests differ and the approval is refused — the approver
  // never signs off on bytes they did not see.
  if (
    args.reviewedDigest !== undefined &&
    args.reviewedDigest.length > 0 &&
    args.reviewedDigest !== head.digest
  ) {
    throw new FactoryApprovalError(
      'manifest-digest-mismatch',
      `approval: the module changed since it was reviewed (reviewed ${args.reviewedDigest.slice(0, 12)}…, current ${head.digest.slice(0, 12)}…)`,
    );
  }

  const roster = args.roster ?? (await buildTenantApproverRoster(tenantId));

  // The SoD triad, via the SAME identity.ts logic decideMerge uses: approver is
  // an enrolled human (DENY-wins), approver ≠ implementer, approver ≠ verifier,
  // verifier ≠ implementer. Reject the approval outright on any violation.
  const policy = buildSegregationPolicy(
    {
      implementer: head.manifest.implementer,
      verifier: head.manifest.verifier,
      approver: approverIdentity,
    },
    roster,
  );
  if (!policy.ok || policy.approver === null) {
    throw new FactoryApprovalError(
      'approver-rejected',
      `approval rejected for '${normalizeEmail(approverIdentity)}': ${policy.violations
        .map((v) => v.code)
        .join(', ')}`,
      policy.violations,
    );
  }

  // Idempotency / no-op guard: the same enrolled human cannot approve twice
  // (decideMerge would count them once anyway, but a duplicate would pollute the
  // chain with an inert revision).
  for (const existing of head.manifest.approvers) {
    const existingHuman = resolveEnrolledHuman(existing, roster);
    if (existingHuman !== null && existingHuman.id === policy.approver.id) {
      throw new FactoryApprovalError(
        'already-approved',
        `approval: ${policy.approver.id} has already approved submission ${submissionId}`,
      );
    }
  }

  const next = appendApprovalToManifest(head.manifest, approverIdentity);
  const digest = computeManifestDigest(next);

  const recorded = await recordApprovalRevision(tenantId, {
    submissionId,
    moduleId: head.moduleId,
    manifest: next,
    digest,
    approverIdentity,
    approverHumanId: policy.approver.id,
    actor,
  });

  // The submission is now human-approved (not yet merged — the gate runs at
  // promotion). Guard the transition so a re-approval on an already-merged
  // submission does not walk it backward.
  if (submission.status !== 'merged' && submission.status !== 'approved') {
    await transitionStatus(tenantId, submissionId, 'approved', actor);
  }

  logger.info(
    { tenantId, submissionId, revision: recorded.revision, approver: policy.approver.id },
    'factory: submitter approval recorded',
  );

  return {
    manifest: recorded.manifest,
    digest: recorded.digest,
    revision: recorded.revision,
    approverHumanId: policy.approver.id,
  };
}

// ── request changes (feedback) ───────────────────────────────────────────────

export interface RequestChangesArgs {
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly feedback: string;
  readonly actor: string;
}

// Record a `feedback` review round carrying the submitter's note and transition
// the submission to `changes_requested`. The thread is fully reconstructable
// from the review row + the audit log.
export async function requestChanges(args: RequestChangesArgs): Promise<FactorySubmissionRecord> {
  const { tenantId, submissionId, feedback, actor } = args;
  const submission = await getSubmission(tenantId, submissionId);
  if (!submission) {
    throw new FactoryApprovalError(
      'submission-not-found',
      `requestChanges: submission ${submissionId} not found in tenant ${tenantId}`,
    );
  }
  const priorRounds = await countReviews(tenantId, submissionId);
  await recordReview(
    tenantId,
    {
      submissionId,
      round: priorRounds + 1,
      verdict: 'feedback',
      gaps: [{ ruleId: 'submitter_feedback', detail: feedback }],
    },
    actor,
  );
  return transitionStatus(tenantId, submissionId, 'changes_requested', actor);
}

// ── read-only decision preview (for the review surface) ──────────────────────

export interface PreviewMergeArgs {
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly roster?: HumanRoster;
}

// Compute the merge decision WITHOUT acting on it — the review surface shows
// this so the submitter sees whether promotion would be allowed and, if not,
// exactly why. Pure read (no writes); default-deny via decideMerge.
export async function previewMergeDecision(args: PreviewMergeArgs): Promise<MergeDecision> {
  const roster = args.roster ?? (await buildTenantApproverRoster(args.tenantId));
  const head = await getLatestManifest(args.tenantId, args.submissionId);
  // Re-derive the oracle adequacy from the PERSISTED frozen oracle bound to the
  // manifest's spec digest (never a stored boolean). Null when none is frozen →
  // the gate denies (oracle-missing).
  const oracle = head
    ? await loadOracleGateInput(args.tenantId, args.submissionId, head.manifest.specDigest)
    : null;
  return decideMerge({
    manifest: head ? head.manifest : null,
    claimedDigest: head ? head.digest : null,
    roster,
    oracle,
  });
}

// ── gated merge execution ─────────────────────────────────────────────────────

export interface ExecutePromotionArgs {
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly actor: string;
  readonly roster?: HumanRoster;
}

export interface PromotionResult {
  readonly decision: MergeDecision;
  readonly promoted: boolean;
  // Set only when promoted — the manifest digest that was promoted (the CI/CD
  // handoff anchor). null otherwise.
  readonly manifestDigest: string | null;
  // True when the submission was ALREADY merged (idempotent no-op).
  readonly alreadyMerged: boolean;
}

// Consult decideMerge with the REAL inputs and act on the decision, fail-closed.
// ALLOW → promote (status merged + recorded promotion event). DENY → refuse,
// record the reasons, never promote. Never performs an actual git merge — the
// promotion event is the recorded CI/CD handoff seam.
export async function executePromotion(args: ExecutePromotionArgs): Promise<PromotionResult> {
  const { tenantId, submissionId, actor } = args;

  const submission = await getSubmission(tenantId, submissionId);
  if (!submission) {
    throw new FactoryApprovalError(
      'submission-not-found',
      `promotion: submission ${submissionId} not found in tenant ${tenantId}`,
    );
  }
  if (submission.status === 'merged') {
    // Idempotent: already promoted. Do not re-emit or walk state.
    return {
      decision: { allowed: true, reasons: [], requiredApprovers: 0, approverCount: 0 },
      promoted: false,
      manifestDigest: null,
      alreadyMerged: true,
    };
  }

  const roster = args.roster ?? (await buildTenantApproverRoster(tenantId));
  const head = await getLatestManifest(tenantId, submissionId);

  // Re-derive oracle adequacy from the persisted frozen oracle bound to the
  // manifest's spec digest. This is the depth gate (reconciliation gap #2): an
  // inadequate oracle DENIES even a fully-approved T0 change.
  const oracle = head
    ? await loadOracleGateInput(tenantId, submissionId, head.manifest.specDigest)
    : null;

  // decideMerge is default-deny; a missing manifest OR a missing/inadequate
  // oracle denies.
  const decision = decideMerge({
    manifest: head ? head.manifest : null,
    claimedDigest: head ? head.digest : null,
    roster,
    oracle,
  });

  if (!decision.allowed) {
    await appendEvent(tenantId, {
      eventType: 'factory_merge_denied',
      actor,
      payload: {
        submissionId,
        moduleId: head?.moduleId ?? null,
        manifestDigest: head?.digest ?? null,
        reasons: [...decision.reasons],
        requiredApprovers: decision.requiredApprovers,
        approverCount: decision.approverCount,
      },
    });
    logger.warn(
      { tenantId, submissionId, reasons: decision.reasons },
      'factory: merge REFUSED by the SoD gate',
    );
    return { decision, promoted: false, manifestDigest: null, alreadyMerged: false };
  }

  // ALLOW. Promote: mark the submission merged, then record the promotion (the
  // module is now enable-eligible and would enter the CI/CD pipeline — a
  // recorded no-op seam until Phase 2 code-gen lands).
  await transitionStatus(tenantId, submissionId, 'merged', actor);
  const manifestDigest = head ? head.digest : null;
  await appendEvent(tenantId, {
    eventType: 'factory_module_promoted',
    actor,
    payload: {
      submissionId,
      moduleId: head?.moduleId ?? null,
      manifestDigest,
      approverCount: decision.approverCount,
      requiredApprovers: decision.requiredApprovers,
      // Honest seam marker: the git merge + CI/CD entry is not yet mechanized.
      ciHandoff: 'recorded-no-op',
    },
  });
  logger.info(
    { tenantId, submissionId, manifestDigest, approverCount: decision.approverCount },
    'factory: module PROMOTED by the SoD gate',
  );
  return { decision, promoted: true, manifestDigest, alreadyMerged: false };
}
