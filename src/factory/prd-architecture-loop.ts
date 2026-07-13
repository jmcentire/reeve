// Orchestration for the PRD-refinement + architecture-agreement loop — the
// FRONT HALF of the founder's pipeline (see src/agents/factory-analyst.ts).
//
// This module wires the factory-analyst's structured turn OUTCOMES (domain
// values — factory/ may not import agents/) to the persisted submission state,
// the DETERMINISTIC comprehensiveness gate, and the spec-version lineage. The
// web surface (src/web/factory/conversation.tsx) calls the agent, then hands
// the agent's domain-typed outcome here to apply the privileged effects.
//
// THE GATE IS THE FLOOR, AT EVERY STEP. The factory-analyst can PROPOSE PRD
// field content (via its declared summary), but it can never mark a submission
// comprehensive: `evaluateComprehensiveness` — the pure, structural,
// LLM-free gate (src/domain/factory/comprehensiveness.ts) — is re-run here and
// is the sole authority. An agent that declares the PRD well-defined while a
// required field is empty/thin still yields `needs_info`; the submission never
// reaches architecture. `openArchitectureProposal` RE-CHECKS the gate before
// letting an architecture be proposed, and `lockAgreedArchitecture` re-checks
// it again before locking — belt-and-suspenders, so no path skips the floor.
//
// Module boundary: factory/ imports domain/ + persistence/ + its own siblings
// (comprehensiveness-loop, spec-version); NEVER agents/ or web/.

import {
  type ComprehensivenessResult,
  evaluateComprehensiveness,
} from '../domain/factory/comprehensiveness.js';
import type {
  FactoryAnalystTurnKind,
  FactoryArchitectureDoc,
  FactoryGap,
  FactoryPrdSummary,
  FactorySubmissionStatus,
} from '../domain/factory/types.js';
import type { TenantId } from '../domain/types.js';
import {
  appendConversationTurn,
  getLatestTurnByKind,
} from '../persistence/factory-conversations.js';
import {
  type FactorySpecVersionRecord,
  getLatestSpecVersion,
  recordSpecVersion,
} from '../persistence/factory-spec-versions.js';
import {
  type FactorySubmissionId,
  type FactorySubmissionRecord,
  type SubmissionFieldPatch,
  getSubmission,
  transitionStatus,
  updateSubmissionFields,
} from '../persistence/factory-submissions.js';
import { toComprehensivenessFields } from './comprehensiveness-loop.js';
import { buildNextSpecVersion } from './spec-version.js';

const LOOP_ACTOR_SYSTEM = 'system:factory';

// ── typed errors (no bare throws cross this boundary) ────────────────────────

export type PrdArchitectureErrorCode =
  | 'submission-not-found'
  | 'prd-not-ready'
  | 'no-architecture-proposal'
  | 'no-prd-summary'
  | 'wrong-status'
  | 'no-op-amendment';

export class PrdArchitectureError extends Error {
  constructor(
    readonly code: PrdArchitectureErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PrdArchitectureError';
  }
}

async function loadSubmissionOrThrow(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<FactorySubmissionRecord> {
  const submission = await getSubmission(tenantId, submissionId);
  if (!submission) {
    throw new PrdArchitectureError(
      'submission-not-found',
      `prd-architecture-loop: submission ${submissionId} not found in tenant ${tenantId}`,
    );
  }
  return submission;
}

// Statuses from which entering `refining` is a valid forward/lateral move. We
// never walk BACK to refining from an architecture stage or a terminal state.
const REFINING_ENTRY: ReadonlySet<FactorySubmissionStatus> = new Set([
  'intake',
  'needs_info',
  'comprehensive',
]);

// Statuses from which the gate promoting the PRD to `comprehensive` is valid.
// `comprehensive` itself is excluded (already there — no redundant self-
// transition); the architecture/terminal stages are excluded (never walk back).
const COMPREHENSIVE_ENTRY: ReadonlySet<FactorySubmissionStatus> = new Set([
  'intake',
  'needs_info',
  'refining',
]);

// ── PRD-readiness (pure gate re-evaluation; NO side effects) ─────────────────

export interface PrdReadiness {
  // True iff a PRD summary has been declared AND the deterministic gate passes.
  readonly ready: boolean;
  readonly hasPrdSummary: boolean;
  readonly verdict: ComprehensivenessResult['verdict'];
  readonly gaps: readonly FactoryGap[];
}

// Evaluate whether the submission is ready to move to architecture, WITHOUT
// mutating anything. The web GET uses this to decide whether to offer "Propose
// architecture". `ready` requires BOTH the agent's declared PRD summary AND the
// structural gate passing — the agent's declaration alone never suffices.
export async function evaluatePrdReadiness(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<PrdReadiness> {
  const submission = await loadSubmissionOrThrow(tenantId, submissionId);
  const prdSummaryTurn = await getLatestTurnByKind(tenantId, submissionId, 'prd_summary');
  const result = evaluateComprehensiveness(toComprehensivenessFields(submission));
  return {
    ready: prdSummaryTurn !== null && result.verdict === 'comprehensive',
    hasPrdSummary: prdSummaryTurn !== null,
    verdict: result.verdict,
    gaps: result.gaps,
  };
}

// ── PRD-phase advance (after the agent's PRD-phase turn) ─────────────────────

export type PrdStage = 'refining' | 'prd_ready' | 'needs_info';

export interface AdvancePrdTurnArgs {
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly actor: string;
  // The agent's structured outcome (domain values, extracted by the web route
  // from the factory-analyst result — factory/ never imports agents/).
  readonly kind: FactoryAnalystTurnKind;
  // Present iff kind === 'prd_summary'.
  readonly prd?: FactoryPrdSummary | undefined;
}

export interface AdvancePrdTurnResult {
  readonly stage: PrdStage;
  readonly status: FactorySubmissionStatus;
  readonly gaps: readonly FactoryGap[];
}

// Interpret the agent's PRD-phase turn and apply the deterministic gate as the
// sole authority. On a `prd_summary`, the agent's proposed field content is
// applied to the submission, THEN the gate independently re-evaluates:
//   * comprehensive → transition to `comprehensive`, stage `prd_ready`;
//   * needs_info    → stay in `refining`, record the gaps as a system note.
// On a `question`/`message`, the thread stays in `refining`.
export async function advanceAfterPrdTurn(args: AdvancePrdTurnArgs): Promise<AdvancePrdTurnResult> {
  const { tenantId, submissionId, actor, kind, prd } = args;
  const submission = await loadSubmissionOrThrow(tenantId, submissionId);

  if (kind === 'prd_summary' && prd) {
    // Apply the agent's PROPOSED fields (non-empty only — never clear a field).
    const patch = prdToFieldPatch(prd);
    if (Object.keys(patch).length > 0) {
      await updateSubmissionFields(tenantId, submissionId, patch, actor);
    }
    const updated = await loadSubmissionOrThrow(tenantId, submissionId);

    // THE FLOOR: the deterministic, structural gate — never the agent — decides.
    const result = evaluateComprehensiveness(toComprehensivenessFields(updated));

    if (result.verdict === 'comprehensive') {
      if (COMPREHENSIVE_ENTRY.has(updated.status)) {
        await transitionStatus(tenantId, submissionId, 'comprehensive', actor);
      }
      await appendConversationTurn(
        tenantId,
        {
          submissionId,
          role: 'system',
          turnKind: 'system_note',
          content:
            'The deterministic comprehensiveness gate passed — the PRD is structurally complete. You can propose an architecture.',
          payload: { verdict: 'comprehensive' },
        },
        LOOP_ACTOR_SYSTEM,
      );
      return { stage: 'prd_ready', status: 'comprehensive', gaps: [] };
    }

    // Gate found gaps: the agent's declaration does NOT override it.
    await ensureRefining(tenantId, submission.status, submissionId, actor);
    await appendConversationTurn(
      tenantId,
      {
        submissionId,
        role: 'system',
        turnKind: 'system_note',
        content: `The comprehensiveness gate still needs more before this PRD is complete: ${result.gaps
          .map((g) => g.detail)
          .join(' ')}`,
        payload: { verdict: 'needs_info', gaps: [...result.gaps] },
      },
      LOOP_ACTOR_SYSTEM,
    );
    return { stage: 'needs_info', status: 'refining', gaps: result.gaps };
  }

  // A clarifying question or free-text turn: the conversation is active.
  await ensureRefining(tenantId, submission.status, submissionId, actor);
  return { stage: 'refining', status: 'refining', gaps: [] };
}

async function ensureRefining(
  tenantId: TenantId,
  currentStatus: FactorySubmissionStatus,
  submissionId: FactorySubmissionId,
  actor: string,
): Promise<void> {
  if (REFINING_ENTRY.has(currentStatus) && currentStatus !== 'refining') {
    await transitionStatus(tenantId, submissionId, 'refining', actor);
  }
}

// Build the field patch from the agent's proposed PRD, including ONLY non-empty
// fields (never clearing an existing value — updateSubmissionFields COALESCEs).
// The patch is assembled immutably (SubmissionFieldPatch fields are readonly).
function prdToFieldPatch(prd: FactoryPrdSummary): SubmissionFieldPatch {
  return {
    ...(prd.title.trim().length > 0 ? { title: prd.title } : {}),
    ...(prd.problemStatement.trim().length > 0 ? { problemStatement: prd.problemStatement } : {}),
    ...(prd.acceptanceCriteria.trim().length > 0
      ? { acceptanceCriteria: prd.acceptanceCriteria }
      : {}),
    ...(prd.affectedSurface.trim().length > 0 ? { affectedSurface: prd.affectedSurface } : {}),
    ...(prd.concreteExample.trim().length > 0 ? { concreteExample: prd.concreteExample } : {}),
    ...(prd.additiveScope.trim().length > 0 ? { additiveScope: prd.additiveScope } : {}),
  };
}

// ── architecture proposal (after the agent's architecture-phase turn) ────────

export interface OpenArchitectureArgs {
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly actor: string;
}

// Transition to `architecture_proposed` once the agent has recorded a proposal.
// FLOOR (re-checked here, independent of status): a PRD summary must exist AND
// the deterministic gate must currently pass — so an architecture can never be
// proposed on top of an incomplete PRD, no matter what the agent claimed.
export async function openArchitectureProposal(args: OpenArchitectureArgs): Promise<void> {
  const { tenantId, submissionId, actor } = args;
  const submission = await loadSubmissionOrThrow(tenantId, submissionId);
  const readiness = await evaluatePrdReadiness(tenantId, submissionId);
  if (!readiness.ready) {
    throw new PrdArchitectureError(
      'prd-not-ready',
      'openArchitectureProposal: the PRD is not ready — declare it well-defined and pass the comprehensiveness gate first',
    );
  }
  const proposal = await getLatestTurnByKind(tenantId, submissionId, 'architecture_proposal');
  if (!proposal) {
    throw new PrdArchitectureError(
      'no-architecture-proposal',
      'openArchitectureProposal: no architecture proposal turn has been recorded',
    );
  }
  if (submission.status !== 'architecture_proposed') {
    await transitionStatus(tenantId, submissionId, 'architecture_proposed', actor);
  }
}

// Re-open an agreed architecture for amendment: architecture_agreed →
// architecture_proposed, so a fresh proposal + accept mints a NEW spec version.
export async function reopenArchitecture(args: OpenArchitectureArgs): Promise<void> {
  const { tenantId, submissionId, actor } = args;
  const submission = await loadSubmissionOrThrow(tenantId, submissionId);
  if (submission.status !== 'architecture_agreed') {
    throw new PrdArchitectureError(
      'wrong-status',
      `reopenArchitecture: expected architecture_agreed, got ${submission.status}`,
    );
  }
  await transitionStatus(tenantId, submissionId, 'architecture_proposed', actor);
}

// ── lock (the human accepted) ────────────────────────────────────────────────

export interface LockArchitectureArgs {
  readonly tenantId: TenantId;
  readonly submissionId: FactorySubmissionId;
  readonly actor: string;
}

export interface LockArchitectureResult {
  readonly version: number;
  readonly digest: string;
  readonly parentDigest: string | null;
  readonly specVersion: FactorySpecVersionRecord;
}

// Lock the agreed spec (PRD + latest proposed architecture) as the next spec
// version and transition to `architecture_agreed`. FLOOR: status must be
// `architecture_proposed`, both a PRD summary and an architecture proposal must
// exist, and the gate must still pass. The digest is over PRD + architecture
// (src/factory/spec-version.ts); a post-lock amendment mints v2 with
// parentDigest = v1's digest. Re-locking byte-identical content is a no-op error.
export async function lockAgreedArchitecture(
  args: LockArchitectureArgs,
): Promise<LockArchitectureResult> {
  const { tenantId, submissionId, actor } = args;
  const submission = await loadSubmissionOrThrow(tenantId, submissionId);
  if (submission.status !== 'architecture_proposed') {
    throw new PrdArchitectureError(
      'wrong-status',
      `lockAgreedArchitecture: expected architecture_proposed, got ${submission.status}`,
    );
  }

  // The gate must still hold — defense in depth against a PRD that regressed.
  const readiness = await evaluatePrdReadiness(tenantId, submissionId);
  if (!readiness.ready) {
    throw new PrdArchitectureError(
      'prd-not-ready',
      'lockAgreedArchitecture: the PRD no longer passes the comprehensiveness gate',
    );
  }

  const prdTurn = await getLatestTurnByKind(tenantId, submissionId, 'prd_summary');
  if (!prdTurn) {
    throw new PrdArchitectureError(
      'no-prd-summary',
      'lockAgreedArchitecture: no PRD summary to lock',
    );
  }
  const archTurn = await getLatestTurnByKind(tenantId, submissionId, 'architecture_proposal');
  if (!archTurn) {
    throw new PrdArchitectureError(
      'no-architecture-proposal',
      'lockAgreedArchitecture: no architecture proposal to lock',
    );
  }

  const prd = prdTurn.payload as unknown as FactoryPrdSummary;
  const architecture = archTurn.payload as unknown as FactoryArchitectureDoc;

  const prior = await getLatestSpecVersion(tenantId, submissionId);
  const next = buildNextSpecVersion(
    prior ? { version: prior.version, digest: prior.digest } : null,
    { prd, architecture },
  );

  // No-op amendment guard: an "amendment" that changed nothing would re-hash to
  // the parent digest. Refuse rather than mint a hollow version.
  if (prior && next.digest === prior.digest) {
    throw new PrdArchitectureError(
      'no-op-amendment',
      'lockAgreedArchitecture: the spec is byte-identical to the current version — nothing to amend',
    );
  }

  const specVersion = await recordSpecVersion(tenantId, {
    submissionId,
    version: next.version,
    digest: next.digest,
    parentDigest: next.parentDigest,
    prd,
    architecture,
    lockedBy: actor,
  });

  await transitionStatus(tenantId, submissionId, 'architecture_agreed', actor);

  return {
    version: next.version,
    digest: next.digest,
    parentDigest: next.parentDigest,
    specVersion,
  };
}

// The spec digest a later generation run binds as the SoD manifest specDigest —
// the head spec version's content-address (PRD + agreed architecture). Null
// until a spec has been locked. This is the concrete "extend the spec-digest
// computation so the locked spec = PRD + agreed architecture" binding.
export async function specDigestForGeneration(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<string | null> {
  const head = await getLatestSpecVersion(tenantId, submissionId);
  return head ? head.digest : null;
}
