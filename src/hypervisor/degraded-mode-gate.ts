// F-008 degraded-mode matrix (kindex 83c2f89aff5d / decision d274dceb8aa6).
//
// Replaces the OLD blanket override ("any degraded mode blocks every external
// mutation") with an action-risk-class x required-governance-dependency
// INTERSECTION. Jeremy's single principle: degraded mode gates AUTONOMOUS and
// IRREVERSIBLE actions, never operator-approved reversible ones; an unhealthy
// component gates ONLY the actions that require it.
//
//   - SCRAM (operator total override) + emergency-readonly (derived global
//     read-only) + a stale aggregator => DEFER every external mutation.
//   - manual-only constrains AUTONOMY: it defers an autonomous ship but permits
//     an operator-approved action (the human is directing it).
//   - audit-degraded (Tessera lagging) defers any action that REQUIRES the
//     audit chain (irreversible/deferred), but lets reversible actions through.
//   - baton-paused (canary auto-promote suspended) + classification-fail-closed
//     (decision gate already routes auto-ship to review) do not block here.
//
// Pure domain logic: the DegradedMode arrives as a plain string so this module
// has no cross-layer import; the caller (jobs/outbound-action.ts) reads the
// mode and passes the action's type + provenance.

import type { ActionType } from './review-classes.js';

// Reversible = undoable / no external irreversible side effect (internal DB
// writes, proposals, operator config). Irreversible = an external vendor
// mutation that cannot be recalled (a sent message, a refund, an FSM job).
export type RiskClass = 'reversible' | 'irreversible';

// Stack-health governance components an action depends on. v0 models the audit
// chain (Tessera); the matrix intersects this with the degraded mode so a
// lagging component gates only the actions that require it.
export type GovernanceComponent = 'tessera';

export interface ActionGovernance {
  readonly riskClass: RiskClass;
  readonly requiredGovernance: readonly GovernanceComponent[];
}

// An irreversible external mutation requires a healthy audit chain (Tessera):
// the irreversible act must be attestable. A reversible/internal action needs
// no degraded-mode governance dependency.
const IRREVERSIBLE_EXTERNAL: ActionGovernance = {
  riskClass: 'irreversible',
  requiredGovernance: ['tessera'],
};
const REVERSIBLE_INTERNAL: ActionGovernance = {
  riskClass: 'reversible',
  requiredGovernance: [],
};

// Per-action governance. EXHAUSTIVE over ActionType (the Record type enforces
// it): adding an action type forces a deliberate risk-class decision here.
export const ACTION_GOVERNANCE: Record<ActionType, ActionGovernance> = {
  // External, irreversible sends (a dispatched message cannot be recalled).
  send_email_reply: IRREVERSIBLE_EXTERNAL,
  send_sms_reply: IRREVERSIBLE_EXTERNAL,
  send_appointment_confirmation: IRREVERSIBLE_EXTERNAL,
  send_faq_reply: IRREVERSIBLE_EXTERNAL,
  send_quote: IRREVERSIBLE_EXTERNAL,
  send_payment_reminder: IRREVERSIBLE_EXTERNAL,
  // External irreversible vendor mutations (money moved, dispute submitted,
  // FSM job created).
  issue_refund: IRREVERSIBLE_EXTERNAL,
  reply_to_dispute: IRREVERSIBLE_EXTERNAL,
  sync_booking_to_fsm: IRREVERSIBLE_EXTERNAL,
  // Internal / reversible: DB-state writes that can be rescheduled, canceled,
  // re-proposed, or re-configured; no external irreversible side effect.
  book_appointment: REVERSIBLE_INTERNAL,
  reschedule_appointment: REVERSIBLE_INTERNAL,
  cancel_appointment: REVERSIBLE_INTERNAL,
  propose_supply_pickup_run: REVERSIBLE_INTERNAL,
  propose_pricing_model: REVERSIBLE_INTERNAL,
  set_tenant_policy: REVERSIBLE_INTERNAL,
  access_request: REVERSIBLE_INTERNAL,
  close_account: REVERSIBLE_INTERNAL,
  export_data: REVERSIBLE_INTERNAL,
  grant_capability: REVERSIBLE_INTERNAL,
  flag_for_human_review: REVERSIBLE_INTERNAL,
  request_appointment: REVERSIBLE_INTERNAL,
};

// Fail-safe: an unrecognized action type is treated as irreversible (the
// strictest governance), matching the review-class 'sensitive' fallback —
// a new/plugin action type cannot evade the degraded-mode matrix.
export function governanceForActionType(actionType: string): ActionGovernance {
  return (
    (ACTION_GOVERNANCE as Record<string, ActionGovernance>)[actionType] ?? IRREVERSIBLE_EXTERNAL
  );
}

export type DegradedModeGateVerdict = 'allow' | 'defer';

// The matrix. `mode` is a DegradedMode value (string), `stale` the aggregator
// staleness flag, `autoShipped` true for an autonomous ship / false for an
// operator-approved action. Returns 'defer' when the action must NOT ship in
// the current mode (the caller holds it / requeues it — never a failure).
export function degradedModeGate(args: {
  readonly mode: string;
  readonly stale: boolean;
  readonly actionType: string;
  readonly autoShipped: boolean;
}): DegradedModeGateVerdict {
  // Total blocks / fail-closed: a stale aggregator or the derived global
  // read-only mode defers EVERY external mutation. (SCRAM, the operator total
  // override, is enforced separately and is preserved.)
  if (args.stale || args.mode === 'emergency-readonly') return 'defer';

  const governance = governanceForActionType(args.actionType);
  switch (args.mode) {
    case 'manual-only':
      // Constrain autonomy, not human-directed execution.
      return args.autoShipped ? 'defer' : 'allow';
    case 'audit-degraded':
      // Tessera lagging → defer actions that require the audit chain
      // (irreversible/deferred), regardless of provenance; let reversible
      // actions through.
      return governance.requiredGovernance.includes('tessera') ? 'defer' : 'allow';
    default:
      // safe, baton-paused (canary-promote suspended only), and
      // classification-fail-closed (the decision gate routes auto-ship to
      // human review; the shipper does not double-gate) → allow.
      return 'allow';
  }
}
