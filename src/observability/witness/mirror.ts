// Mirror pending Reeve actions into @stack/witness as decisions.
// Phase 2F of the unified decision-event schema: actions table stays
// the source of truth for the action lifecycle (disposition,
// payload, shipped_at), and witness becomes the canonical
// human-decision gate that other Exemplar consumers (scram,
// covenant, signet) can also use uniformly.
//
// Wiring is additive: createAction() with disposition='pending'
// fires a fire-and-forget call to witness.askAsync(). If witness
// is unavailable or the store throws, the action lifecycle still
// works — operators can still resolve via the legacy review queue.
// The dual-write is what enables the migration path: existing
// operator UI keeps reading the actions table via the review queue
// ("To Do"). (The former /operator/witness inbox that read
// witness.listOpen has been retired; only the platform alarm-page
// ack surface at /operator/alarms still reads witness directly.)

import type { Approval } from '@stack/witness';
import { createWitness } from '@stack/witness';
import type { OperatorId, TenantId } from '../../domain/types.js';
import { tenantId as toTenantId } from '../../domain/types.js';
import type { Action, ActionId } from '../../persistence/actions.js';
import { logger } from '../logger.js';

// GAP-F-010 cycle break: persistence/actions.ts statically imports this
// module (createAction fires mirrorPendingActionToWitness). To avoid a
// RUNTIME import cycle (actions ⇄ witness/mirror), the back-reference into
// actions (decideAction + the actionId brand caster) is resolved lazily
// inside the witness onAnswered callback — which only runs long after
// module init, when an operator resolves a decision. This is an init-order
// cycle break between two layers that may legally reference each other
// (observability → persistence is allowed); it is NOT a layer-rule evasion
// (contrast the F-003 persistence→jobs dynamic import, which evaded the
// agents-can't-reach-vendors boundary). The TYPE imports above stay static.
async function loadActionsWriter(): Promise<{
  decideAction: typeof import('../../persistence/actions.js').decideAction;
  toActionId: typeof import('../../persistence/actions.js').actionId;
}> {
  const mod = await import('../../persistence/actions.js');
  return { decideAction: mod.decideAction, toActionId: mod.actionId };
}

// Cached witness instance. createWitness reads the canonical
// configuration (in-memory store unless setStore() was called at
// boot — which Reeve does in stack-adapters.ts).
let cachedWitness: ReturnType<typeof createWitness> | undefined;

function getWitness(): ReturnType<typeof createWitness> {
  if (!cachedWitness) {
    cachedWitness = createWitness({
      // Per-kind two-person policy. Reeve's review queue today is
      // single-operator; two-person gates land when a tenant has
      // requires_two_person policy active (followup).
      policies: {
        'reeve.action.review': { requiresTwoPerson: false },
      },
    });
  }
  return cachedWitness;
}

// Map an action's review class to the surfaces the decision should
// dispatch to. v0: only 'inbox' (which is the operator review queue
// UI). pagerduty/slack/sms wire when an operator configures them.
function surfacesForAction(_action: Action): readonly ('inbox' | 'pagerduty' | 'slack' | 'sms')[] {
  // SENSITIVE actions (compliance gates, refunds, ownership transfer)
  // could escalate to pagerduty in v1; stay inbox-only for v0.
  return ['inbox'];
}

// Roles authorized to answer this kind of decision. v0: all roles
// can answer review queue decisions. Phase 2 plan: per-action-type
// authorization derived from operators_one_owner_per_tenant + skill
// catalog.
function authorizedRolesForAction(_action: Action): readonly string[] {
  return ['owner', 'master', 'journeyman', 'apprentice', 'bookkeeper'];
}

export async function mirrorPendingActionToWitness(action: Action): Promise<void> {
  if (action.disposition !== 'pending') return;
  try {
    const witness = getWitness();
    const decisionId = await witness.askAsync(
      {
        kind: 'reeve.action.review',
        input: {
          tenant_id: action.tenantId,
          action_id: action.id,
          action_type: action.actionType,
          review_class: action.reviewClass,
          confidence: action.confidence,
          payload: action.payload,
          rationale: action.rationale,
          customer_id: action.customerId,
          conversation_id: action.conversationId,
        },
        responseShape: {
          type: 'object',
          properties: {
            approved: { type: 'boolean' },
            rationale: { type: 'string' },
          },
          required: ['approved'],
        },
        authorizedRoles: authorizedRolesForAction(action),
        surfaces: surfacesForAction(action),
        // Soft escalation hint. Operator review queue surfaces this
        // visually when timeout passes; not a hard deadline.
        timeoutMs: 24 * 60 * 60_000, // 24h
      },
      // onAnswered fires when an operator resolves via witness.
      // Mirror the resolution back onto Reeve's actions disposition
      // so the legacy review queue UI stays in sync.
      (approval: Approval) => {
        void mirrorApprovalToAction(action, approval);
      },
    );
    logger.debug(
      {
        action_id: action.id,
        decision_id: decisionId,
        kind: 'reeve.action.review',
      },
      'witness.action_mirrored',
    );
  } catch (err) {
    // Fire-and-forget: a witness failure must not poison the action
    // lifecycle. Operators can still resolve the action via the
    // legacy review queue.
    logger.warn(
      {
        action_id: action.id,
        err: err instanceof Error ? err.message : String(err),
      },
      'witness.mirror_failed',
    );
  }
}

// When a witness decision resolves, mirror the operator's choice
// onto Reeve's actions table. The action's disposition flips to
// 'approved' or 'rejected' so the legacy review-queue UI shows the
// resolution and the outbound shipper sees the disposition update.
async function mirrorApprovalToAction(action: Action, approval: Approval): Promise<void> {
  try {
    const output = approval.output as { approved?: boolean } | null;
    const approved = output?.approved === true || approval.status === 'approved';
    const disposition = approved ? 'approved' : 'rejected';
    const { decideAction, toActionId } = await loadActionsWriter();
    const tenantId: TenantId = toTenantId(action.tenantId);
    const aid: ActionId = toActionId(action.id);
    const operatorId = approval.decidedBy as OperatorId;
    await decideAction(tenantId, aid, {
      disposition,
      operatorId,
    });
    logger.info(
      {
        action_id: action.id,
        decision_id: approval.decisionId,
        disposition,
        decided_by: approval.decidedBy,
      },
      'witness.approval_mirrored_to_action',
    );
  } catch (err) {
    // Best-effort: if the action was already decided via the legacy
    // review queue, decideAction throws. Log and continue.
    logger.warn(
      {
        action_id: action.id,
        decision_id: approval.decisionId,
        err: err instanceof Error ? err.message : String(err),
      },
      'witness.approval_mirror_failed',
    );
  }
}
