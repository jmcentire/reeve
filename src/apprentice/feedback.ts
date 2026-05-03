// Operator-decision → apprentice-feedback bridge. The web review-queue
// handler calls decideAction() to mutate the action's disposition;
// after the DB write succeeds, this helper submits the (draft, final)
// pair to apprentice as a labeled training example.
//
// The mapping from reeve's disposition to apprentice's feedback_type:
//
//   approved   (no edit)         -> 'accept'   (operator validates the draft as-is)
//   edited     (payloadFinal set) -> 'edit'     (operator reshaped the draft)
//   rejected                      -> 'reject'   (operator threw the draft out)
//
// Submission is fire-and-forget. The apprentice service is on a
// separate process; if it's down or unreachable, the operator's UI
// response shouldn't stall. Errors are logged at warn level; the
// queue stays responsive.
//
// In v0.5 the request_id passed to apprentice is the action id —
// reeve's Receptionist does not currently call apprentice's `/v1/run`
// (the agent loop calls Anthropic directly), so there's no prior
// request to link to. This is acceptable: apprentice's feedback
// endpoint just needs a non-empty request_id, and using the action id
// gives us a stable identifier that links back to reeve's records.

import type { Action } from '../persistence/actions.js';
import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { getApprenticeClient } from './client.js';
import {
  type FeedbackType,
  type SkillName,
  skillNameFor,
} from './types.js';

interface EmitFeedbackArgs {
  readonly tenantId: TenantId;
  readonly action: Action;
}

// Translates a decided action into an apprentice feedback record and
// submits it. Returns nothing; errors are caught and logged.
export async function emitDecisionFeedback(args: EmitFeedbackArgs): Promise<void> {
  const { tenantId, action } = args;

  const feedbackType = mapDispositionToFeedback(action.disposition);
  if (!feedbackType) {
    // Dispositions like 'pending', 'shipped', 'failed' aren't operator
    // decisions and don't generate feedback. Silently skip.
    return;
  }

  const skill: SkillName = skillNameFor(tenantId, action.actionType);
  const client = getApprenticeClient();

  try {
    await client.submitFeedback({
      request_id: action.id,
      skill,
      feedback_type: feedbackType,
      ...(action.payloadFinal ? { edited_output: action.payloadFinal } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(
      { tenantId, actionId: action.id, skill, feedbackType, err: msg },
      'apprentice feedback emission failed',
    );
  }
}

function mapDispositionToFeedback(disposition: Action['disposition']): FeedbackType | null {
  switch (disposition) {
    case 'approved':
      return 'accept';
    case 'edited':
      return 'edit';
    case 'rejected':
      return 'reject';
    default:
      return null;
  }
}
