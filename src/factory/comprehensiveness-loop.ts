// Comprehensiveness review loop (plan 06, Phase 1).
//
// Orchestrates review ROUNDS over a persisted submission using the CODIFIED
// domain gate (src/domain/factory/comprehensiveness.ts). This module wires
// persistence + the pure gate; it does NOT call an LLM. The optional LLM
// gap-phrasing assist named in the plan is DEFERRED — the codified rules are
// the deliverable and the sole decider (CLAUDE.md hard rule).
//
// Each round:
//   1. evaluate the gate over the submission's STRUCTURED fields;
//   2. if comprehensive  -> record a `comprehensive` review + transition the
//      submission status to 'comprehensive';
//   3. if gaps remain and round < MAX_AUTONOMOUS_ROUNDS -> record a
//      `needs_info` review and ALLOW another round (status unchanged: the
//      user may revise and re-run);
//   4. at the cap with unresolved gaps -> record the `needs_info` review,
//      emit a factory_info_requests row with the structured questions derived
//      from the gaps, and set status 'needs_info'.
//
// DETERMINISTIC: the round number is derived from the count of prior reviews,
// and the gate is a pure function of the fields, so the same submission state
// yields the same outcome. Module boundary: factory/ imports domain/ +
// persistence/ (allowed); never web/.

import {
  type ComprehensivenessFields,
  evaluateComprehensiveness,
} from '../domain/factory/comprehensiveness.js';
import type { FactoryGap, FactoryInfoQuestion } from '../domain/factory/types.js';
import type { TenantId } from '../domain/types.js';
import {
  type FactorySubmissionId,
  type FactorySubmissionRecord,
  countReviews,
  getSubmission,
  recordInfoRequest,
  recordReview,
  transitionStatus,
} from '../persistence/factory-submissions.js';

// The number of autonomous review rounds the gate will run over a submission
// before it escalates to a formal information request. Codified constant, not
// operator-tunable in Phase 1 (flagged to Jeremy alongside the rule set).
export const MAX_AUTONOMOUS_ROUNDS = 3;

const LOOP_ACTOR = 'system:factory';

export type RoundVerdict = 'comprehensive' | 'needs_info';

export interface RoundOutcome {
  readonly round: number;
  readonly verdict: RoundVerdict;
  readonly gaps: readonly FactoryGap[];
  // True when this round hit the cap and persisted a factory_info_requests row
  // + transitioned the submission to 'needs_info'.
  readonly infoRequested: boolean;
}

// Map a persisted submission to the pure gate's structured input. Empty
// strings collapse to null so the gate's substance test treats "" and absent
// identically.
export function toComprehensivenessFields(
  submission: FactorySubmissionRecord,
): ComprehensivenessFields {
  return {
    kind: submission.kind,
    problemStatement: nullIfBlank(submission.problemStatement),
    acceptanceCriteria: nullIfBlank(submission.acceptanceCriteria),
    affectedSurface: nullIfBlank(submission.affectedSurface),
    concreteExample: nullIfBlank(submission.concreteExample),
    additiveScope: nullIfBlank(submission.additiveScope),
  };
}

function nullIfBlank(value: string | null): string | null {
  if (value === null) return null;
  return value.trim().length === 0 ? null : value;
}

// Deterministic gap -> user-facing question. Keyed by the rule id that fired;
// falls back to the gap's own detail for a rule with no canned phrasing (so a
// newly registered rule still produces a question).
const QUESTION_BY_RULE: Readonly<Record<string, string>> = {
  'has-problem-statement':
    'What problem does this solve — what is wrong or missing today, and for whom?',
  'has-acceptance-criteria':
    'How will we know this is done? What observable conditions must hold to accept it?',
  'names-affected-surface': 'Which surface does this touch (a screen, endpoint, job, or module)?',
  'has-concrete-example':
    'Can you give a concrete example (for a bug: reproduction steps + actual vs expected)?',
  'scope-is-additive-expressible':
    'What exactly is ADDED (new module/fields/UI) without changing existing core behavior?',
};

function gapToQuestion(gap: FactoryGap): FactoryInfoQuestion {
  return { ruleId: gap.ruleId, question: QUESTION_BY_RULE[gap.ruleId] ?? gap.detail };
}

// Run ONE comprehensiveness round for a submission. Idempotent per call in the
// sense that the round number is derived from stored review history; calling
// it repeatedly over an unchanged, incomplete submission walks the rounds up
// to the cap and then emits the info request.
export async function runComprehensivenessRound(
  tenantId: TenantId,
  submissionId: FactorySubmissionId,
): Promise<RoundOutcome> {
  const submission = await getSubmission(tenantId, submissionId);
  if (!submission) {
    throw new Error(`comprehensiveness-loop: submission ${submissionId} not found in ${tenantId}`);
  }

  const priorRounds = await countReviews(tenantId, submissionId);
  const round = priorRounds + 1;

  const result = evaluateComprehensiveness(toComprehensivenessFields(submission));

  if (result.verdict === 'comprehensive') {
    await recordReview(
      tenantId,
      { submissionId, round, verdict: 'comprehensive', gaps: [] },
      LOOP_ACTOR,
    );
    await transitionStatus(tenantId, submissionId, 'comprehensive', LOOP_ACTOR);
    return { round, verdict: 'comprehensive', gaps: [], infoRequested: false };
  }

  // Gaps remain.
  await recordReview(
    tenantId,
    { submissionId, round, verdict: 'needs_info', gaps: result.gaps },
    LOOP_ACTOR,
  );

  if (round >= MAX_AUTONOMOUS_ROUNDS) {
    const questions = result.gaps.map(gapToQuestion);
    await recordInfoRequest(tenantId, { submissionId, round, questions }, LOOP_ACTOR);
    await transitionStatus(tenantId, submissionId, 'needs_info', LOOP_ACTOR);
    return { round, verdict: 'needs_info', gaps: result.gaps, infoRequested: true };
  }

  return { round, verdict: 'needs_info', gaps: result.gaps, infoRequested: false };
}
