// Outbound action shipper. Picks up approved/edited actions, routes them
// to the right vendor adapter, and records the side-effect result.
//
// The shipper is the bridge between the operator's decision (made in the
// review queue UI) and the actual external mutation (Gmail send, etc.).
// Run once per scheduler tick.
//
// Shape mirrors poll-gmail's pollAllTenantsForEmail:
//   1. Privileged cross-tenant query lists shippable actions.
//   2. Per action, route by action_type to the right adapter.
//   3. On success, mark shipped + record external_send_id.
//   4. On failure, mark the action 'failed' with the reason on rationale.
//
// The cycle handler is decoupled from pg-boss (lives in scheduler.ts);
// tests can run it directly with stub adapters.

import { AmbiguousDispatchError } from '../adapters/dispatch-errors.js';
import type { TenantEmailSender } from '../adapters/email/tenant-sender-interface.js';
import type { FsmProvider } from '../adapters/fsm/interface.js';
import type { Telephony } from '../adapters/telephony/interface.js';
import { evaluateShipTimeGates } from '../compliance/ship-time-gates.js';
import {
  type ContributionOrigin,
  FIRST_PARTY_ORIGIN,
  __test_clearContributionOrigins,
  recordContributionOrigin,
} from '../domain/contribution-origin.js';
import { canGrantDataAccess, parseDataScope } from '../domain/privilege-context.js';
import type { CustomerId, TenantId } from '../domain/types.js';
import { classifyAction } from '../hypervisor/classifier.js';
import { type Decision, decideWithPolicies } from '../hypervisor/decision.js';
import { degradedModeGate } from '../hypervisor/degraded-mode-gate.js';
import {
  CAPABILITY_DENIED_EVENT,
  POLICY_DENIED_EVENT,
  POLICY_UNAVAILABLE_EVENT,
  type PolicyUnavailableReason,
  TENANT_AUTHORITY_DENIED_EVENT,
  UNSUPPORTED_ACTION_TYPE_EVENT,
} from '../hypervisor/denial-receipts.js';
import { getCurrentPhase } from '../hypervisor/phase.js';
import { checkPolicies } from '../hypervisor/policies.js';
import { validatePolicyValue } from '../hypervisor/policy-schema.js';
import { logger } from '../observability/logger.js';
import {
  DeferredOperationError,
  type OperationExecutionContext,
  OperationOwnershipLost,
  type RecoveryProbeOutcome,
  recordOperation,
  registerOperation,
} from '../observability/operations/index.js';
import { enrichErrorWithPact, withPactKey } from '../observability/sentinel.js';
import { getSystemMode } from '../observability/stack-health/index.js';
import {
  type Action,
  type ActionId,
  backoffShippableAction,
  getActionById,
  listShippableActions,
  markActionFailed,
  markActionShipped,
  markActionUnknownOutcome,
  requeueAutoShippedAction,
} from '../persistence/actions.js';
import { appendAuthorityReceipt } from '../persistence/authority-receipts.js';
import {
  cancelBooking,
  createBooking,
  getBookingById,
  rescheduleBooking,
} from '../persistence/bookings.js';
import { getConversationById } from '../persistence/conversations.js';
import { findCustomerByEmail } from '../persistence/customer-emails.js';
import { appendEvent } from '../persistence/events.js';
import { createCapsuleFromAccessRequestAction } from '../persistence/operator-context-capsules.js';
import { getOperatorById } from '../persistence/operators.js';
import { applyTenantPolicy } from '../persistence/tenant-policies.js';
import { ensureOpenTicketByActionId } from '../persistence/tickets.js';
import { actionTypeAppliesForTenant } from '../plugins/tenant-scope.js';
import { authorityMetadataForActionType } from '../signet/capabilities.js';
import type { SignetClient } from '../signet/interface.js';
import { getSignet } from '../signet/stub.js';
import { effectiveExternalAuthorityForTenant } from './provisioning-service.js';
import {
  SYNC_BOOKING_TO_FSM_ACTION_TYPE,
  performFsmSync,
  proposeFsmSyncAction,
} from './sync-booking-to-fsm.js';

// GAP-F-006: op kind under which each irreversible outbound ship is
// recorded in the operation_manifest. The manifest's single-active-owner
// unique index (operation_manifest_active_op_idx on op_id) is the gate:
// a concurrent or repeat attempt for the same action LOSES the claim and
// never re-calls the vendor; a crash after the vendor call but before the
// local markActionShipped commit leaves an in_flight row that the
// reconciler (F-014) drains rather than the next OUTBOUND_CYCLE tick
// re-shipping a duplicate.
//
// GAP-F-014: recovery is `check_then_retry`. A stranded in_flight ship is
// reconciled by reading the LOCAL action row plus the manifest's durable
// dispatch marker. markActionShipped sets shipped_at + external_send_id
// atomically with the action_shipped event, so shipped_at != null means
// the vendor call AND the local commit both happened → 'done', no re-send.
// If dispatch_attempted_at is set but shipped_at is still null, the
// vendor may have acted and the outcome is unknown → quarantine. Only an
// un-shipped action with no dispatch_attempted_at marker is safe to retry.
// Terminal/foreign states (rejected/failed/missing) → quarantine for a
// human rather than guessing.
export const OUTBOUND_SHIP_OP_KIND = 'reeve.outbound.action.ship';

// Stable op id for an action's ship. Doubles as the idempotency key
// passed to the vendor adapters — derived solely from the action id so a
// retry of the same action produces the same key.
export function shipOpId(actionId: ActionId): string {
  return `ship:${actionId}`;
}

// GAP-F-014: parse the manifest payload back into the (tenantId, actionId)
// the reconciler needs. The payload was written by shipOne as
// { actionId, actionType }; the manifest row also carries tenantId.
function readShipPayload(payload: Readonly<Record<string, unknown>>): {
  tenantId: TenantId;
  actionId: ActionId;
} | null {
  const actionId = payload.actionId;
  const tenantId = payload.tenantId;
  if (typeof actionId !== 'string') return null;
  // tenantId is threaded onto the payload at reconcile time (see the
  // recovery execute/check below); fall back to undefined → caller
  // quarantines if absent.
  if (typeof tenantId !== 'string') return null;
  return { tenantId: tenantId as TenantId, actionId: actionId as ActionId };
}

async function markShipActionUnknownOutcome(
  payload: Readonly<Record<string, unknown>>,
  error: Readonly<Error>,
): Promise<void> {
  const parsed = readShipPayload(payload);
  if (!parsed) {
    throw new Error(
      'reeve.outbound.action.ship: unknown outcome payload missing tenantId/actionId',
    );
  }
  await markActionUnknownOutcome(parsed.tenantId, parsed.actionId, error.message);
}

// GAP-F-014: the check_then_retry probe for a stranded ship. Reads the
// local action row and decides whether the side effect already landed.
export async function probeShipRecovery(
  payload: Readonly<Record<string, unknown>>,
): Promise<RecoveryProbeOutcome> {
  const parsed = readShipPayload(payload);
  if (!parsed) return 'unknown';
  const action = await getActionById(parsed.tenantId, parsed.actionId);
  if (!action) return 'unknown';
  // shipped_at set = vendor call + local commit both happened. Done; do
  // NOT re-send.
  if (action.shippedAt !== null) return 'done';
  // Still awaiting ship (operator-approved/edited, un-shipped) means the
  // crash was before dispatch_attempted_at was written. Safe to retry.
  if (action.disposition === 'approved' || action.disposition === 'edited') {
    return 'not_started';
  }
  // Auto-shipped path: the auto action lands disposition 'shipped_auto'
  // pre-ship via markAutoShipped; an un-shipped one is also safe to retry.
  if (action.disposition === 'shipped_auto' && action.shippedAt === null) {
    return 'not_started';
  }
  // rejected / failed / pending = a human or a prior pass already moved
  // it; don't re-ship from the reconciler.
  return 'failed';
}

// GAP-F-014: the re-ship executed by the reconciler when the probe says
// 'not_started'. Set by registerOutboundShipReconciler() (the shipper
// depends on a TenantEmailSender the reconciler can't construct from a
// payload alone, so the real re-ship path is injected). When unset (tests
// that don't wire it, or a deploy without google oauth), a 'not_started'
// outcome runs this throwing stub → markFailed, the safe no-double-send
// default.
const unwiredShipReconcile = (): Promise<unknown> =>
  Promise.reject(
    new Error(
      'reeve.outbound.action.ship: reconciler execute() not wired; cannot re-ship without an injected sender (call registerOutboundShipReconciler)',
    ),
  );
type ShipReconcileExecute = (
  payload: Readonly<Record<string, unknown>>,
  context?: OperationExecutionContext,
) => Promise<unknown>;

let shipReconcileExecute: ShipReconcileExecute = unwiredShipReconcile;

// Wire the reconciler's re-ship path. The scheduler (poller process)
// calls this at startup with the same senders the OUTBOUND_CYCLE uses, so
// a reconciled 'not_started' ship goes through the SAME gate chain
// (capability + policy + decision) and the SAME idempotency key as a
// normal ship — no gate bypass. Current system-mode safety still applies
// on the reconcile path: a stranded pre-dispatch action must obey the
// state that exists now, not the state that existed before the crash.
export function registerOutboundShipReconciler(deps: {
  emailSender: TenantEmailSender;
  signet: SignetClient;
  telephony?: Telephony;
  fsmProvider?: FsmProvider;
}): void {
  shipReconcileExecute = async (payload, context) => {
    const parsed = readShipPayload(payload);
    if (!parsed) {
      throw new Error('reeve.outbound.action.ship: reconcile payload missing tenantId/actionId');
    }
    const action = await getActionById(parsed.tenantId, parsed.actionId);
    if (!action) {
      throw new Error(
        `reeve.outbound.action.ship: action ${parsed.actionId} not found at reconcile`,
      );
    }
    // reshipUnderReconciler runs the gate chain + handler dispatch with NO
    // manifest wrap — the reconciler already owns the in_flight row, so a
    // nested recordOperation would lose its own claim.
    await reshipUnderReconciler(action, {
      emailSender: deps.emailSender,
      signet: deps.signet,
      ...(context ? { markDispatchAttempted: context.markDispatchAttempted } : {}),
      ...(deps.telephony ? { telephony: deps.telephony } : {}),
      ...(deps.fsmProvider ? { fsmProvider: deps.fsmProvider } : {}),
    });
  };
}

let shipOpRegistered = false;

// Register the ship op kind. Idempotent — safe to call from module load
// AND from tests that reset the registry. recordOperation refuses to run
// for an unregistered kind, so this must happen before the first ship.
export function registerOutboundShipOpKind(): void {
  if (shipOpRegistered) return;
  registerOperation({
    opKind: OUTBOUND_SHIP_OP_KIND,
    // GAP-F-014: re-ship via the injected reconciler path. Only reached
    // when probeShipRecovery returns 'not_started' (the crash was before
    // dispatch_attempted_at was written).
    execute: (payload, context) => shipReconcileExecute(payload, context),
    recovery: { kind: 'check_then_retry', check: probeShipRecovery },
    onUnknownOutcome: markShipActionUnknownOutcome,
  });
  shipOpRegistered = true;
}

// Test-only: clear the registration so a test can re-register against a
// freshly cleared operation registry. Also drops any wired reconciler so
// the "not wired" recovery default is restored between tests.
export function __test_resetOutboundShipOpRegistration(): void {
  shipOpRegistered = false;
  shipReconcileExecute = unwiredShipReconcile;
}

export interface ShipOutboundArgs {
  readonly emailSender: TenantEmailSender;
  // Optional — actions of type 'send_sms_reply' defer when no telephony
  // adapter is provided. Lets the shipper run in environments that
  // haven't wired Telnyx yet without pretending the action shipped.
  readonly telephony?: Telephony;
  // Capability hard-gate at ship time. Defaults to the in-DB stub
  // singleton; tests inject their own client. Re-checked here (not
  // only at propose time) so a credential revoked between approval and
  // ship still blocks the vendor call.
  readonly signet?: SignetClient;
  // GAP-F-003: FSM adapter for sync_booking_to_fsm. Optional — defaults
  // to the real HousecallProAdapter inside performFsmSync. Tests inject
  // a stub so the sync exercises the governed path without hitting HCP.
  readonly fsmProvider?: FsmProvider;
  // Soft cap on actions per cycle so a backlog doesn't monopolize the run.
  readonly limit?: number;
}

export interface ShipOutboundResult {
  readonly considered: number;
  readonly shipped: number;
  readonly failed: number;
  // A vendor dispatch may have happened, but local confirmation failed.
  // These actions are quarantined for operator review, never retried.
  readonly quarantined: number;
  // Runtime dependency outages (for example no telephony adapter wired)
  // are held/backed off rather than silently treated as shipped.
  readonly skippedDependencyUnavailable: number;
  // GAP-F-006: actions whose ship claim was lost to a concurrent or
  // prior attempt (manifest single-active-owner). Not failures.
  readonly skippedClaimLost: number;
  // GAP-F-008: actions the degraded-mode state machine deferred
  // (emergency-readonly / manual-only / stale). Not failures —
  // auto-shipped ones are also counted in `requeued`; human-approved
  // ones are held untouched for the next cycle.
  readonly skippedSystemMode: number;
  // SaaS provisioning core: actions deferred because the TENANT's
  // effective_external_authority denied them (non-active / unprovisioned /
  // billing-blocked / keys-unhealthy). The per-tenant authority dimension on
  // top of the per-system system_mode dimension. NOT a failure — the tenant
  // is just not currently authorized; held/requeued like a system-mode defer.
  readonly skippedTenantAuthority: number;
  // GAP-F-013/F-021: actions deferred because the policy verdict was
  // UNAVAILABLE (store unreachable, or an active policy unknown/malformed) —
  // a fail-closed deferral, distinct from a degraded-mode skip. NOT a failure.
  readonly skippedPolicyUnavailable: number;
  // GAP-F-002: auto-shipped actions the ship-time decision gate sent
  // back to human review (phase demotion / re-classification since the
  // auto-decision). Not failures — they re-appear in the review queue.
  readonly requeued: number;
  readonly errors: ReadonlyArray<{ actionId: ActionId; error: string }>;
}

// Per-action backoff fallback for the case where a DB write fails while
// recording a deferral/failure. Normal pre-dispatch deferrals persist their
// retry window in actions.ship_lease_until; this map only protects the
// process from hammering the same row when even that DB update fails.
const RETRY_BACKOFF_MS = 60_000;
const retryAfter = new Map<ActionId, number>();

async function backoffHeldAction(action: Action, context: string): Promise<void> {
  try {
    await backoffShippableAction(action.tenantId, action.id, RETRY_BACKOFF_MS);
  } catch (err) {
    logger.error(
      {
        actionId: action.id,
        tenantId: action.tenantId,
        err: err instanceof Error ? err.message : String(err),
      },
      `outbound shipper: failed to persist ${context} backoff; using in-memory fallback`,
    );
    retryAfter.set(action.id, Date.now() + RETRY_BACKOFF_MS);
  }
}

export async function shipOutboundActions(args: ShipOutboundArgs): Promise<ShipOutboundResult> {
  return withPactKey('src_jobs_outbound-action', () => shipOutboundActionsInner(args));
}

async function shipOutboundActionsInner(args: ShipOutboundArgs): Promise<ShipOutboundResult> {
  const signet = args.signet ?? getSignet();
  const actions = await listShippableActions(args.limit ?? 200);
  let shipped = 0;
  let failed = 0;
  let quarantined = 0;
  let skippedDependencyUnavailable = 0;
  let skippedBackoff = 0;
  let skippedClaimLost = 0;
  let skippedSystemMode = 0;
  let skippedTenantAuthority = 0;
  let skippedPolicyUnavailable = 0;
  let requeued = 0;
  const errors: Array<{ actionId: ActionId; error: string }> = [];

  const now = Date.now();
  for (const action of actions) {
    const skipUntil = retryAfter.get(action.id);
    if (skipUntil !== undefined) {
      if (now < skipUntil) {
        skippedBackoff += 1;
        continue;
      }
      // Backoff window has elapsed; clear and try again.
      retryAfter.delete(action.id);
    }
    try {
      const outcome = await shipOne(action, {
        emailSender: args.emailSender,
        signet,
        ...(args.telephony ? { telephony: args.telephony } : {}),
        ...(args.fsmProvider ? { fsmProvider: args.fsmProvider } : {}),
      });
      if (outcome.kind === 'shipped') shipped += 1;
    } catch (err) {
      // GAP-F-006: losing the manifest claim is NOT a failure. Another
      // owner (a concurrent tick, or this op's own in_flight row from a
      // prior crashed attempt) holds the action; re-shipping or marking
      // it failed would be exactly the double-ship/incorrect-fail we are
      // preventing. Leave the action untouched (still approved/unshipped
      // or in_flight on the manifest) and move on.
      if (err instanceof OperationOwnershipLost) {
        logger.info(
          { actionId: action.id, tenantId: action.tenantId },
          'outbound shipper: ship claim lost (concurrent or prior attempt owns it); skipping',
        );
        skippedClaimLost += 1;
        continue;
      }
      if (err instanceof AmbiguousDispatchError) {
        quarantined += 1;
        const msg = err.message;
        logger.error(
          { actionId: action.id, tenantId: action.tenantId, err: msg },
          'outbound shipper: ambiguous post-dispatch outcome quarantined',
        );
        errors.push({ actionId: action.id, error: msg });
        continue;
      }
      if (err instanceof OutboundDependencyUnavailableError) {
        skippedDependencyUnavailable += 1;
        logger.warn(
          {
            actionId: action.id,
            tenantId: action.tenantId,
            dependency: err.dependency,
            err: err.message,
          },
          'outbound shipper: dependency unavailable; holding action without dispatch',
        );
        await backoffHeldAction(action, 'dependency-unavailable');
        continue;
      }
      if (err instanceof UnsupportedActionTypeError) {
        failed += 1;
        const msg = err.message;
        logger.error(
          { actionId: action.id, tenantId: action.tenantId, err: msg },
          'outbound shipper: unsupported action type terminalized',
        );
        errors.push({ actionId: action.id, error: msg });
        continue;
      }
      // GAP-7: the action's plugin/factory module is not enabled for this
      // tenant. failModuleNotEnabled already marked the action failed + emitted
      // the receipt; count it (terminal), do not re-mark. Like the unsupported
      // case this is a configuration/authorization fault, not a vendor failure.
      if (err instanceof ModuleNotEnabledError) {
        failed += 1;
        const msg = err.message;
        logger.warn(
          { actionId: action.id, tenantId: action.tenantId, err: msg },
          'outbound shipper: action for a module this tenant has not enabled — blocked fail-closed',
        );
        errors.push({ actionId: action.id, error: msg });
        continue;
      }
      // GAP-F-008: the degraded-mode state machine deferred this ship.
      // NOT a failure (the action is fine; the stack is unhealthy). An
      // auto-shipped action goes back to human review; a human-approved
      // action is left untouched (approved/unshipped) to retry once the
      // mode recovers. Either way the vendor was never called and no
      // manifest row was burned (the gate runs before both).
      if (err instanceof ShipDeferredBySystemModeError) {
        skippedSystemMode += 1;
        if (err.disposition === 'requeue') {
          logger.warn(
            { actionId: action.id, tenantId: action.tenantId, mode: err.mode },
            'outbound shipper: system mode deferred an auto-shipped action back to human review',
          );
          try {
            await requeueAutoShippedAction(
              action.tenantId,
              action.id,
              `system mode ${err.mode}: auto-ship deferred to human review`,
            );
            requeued += 1;
          } catch (requeueErr) {
            logger.error(
              {
                actionId: action.id,
                err: requeueErr instanceof Error ? requeueErr.message : requeueErr,
              },
              'outbound shipper: failed to requeue system-mode-deferred action; backing off',
            );
            await backoffHeldAction(action, 'system-mode-requeue-failure');
          }
        } else {
          logger.warn(
            { actionId: action.id, tenantId: action.tenantId, mode: err.mode },
            'outbound shipper: system mode held a human-approved action; will retry when mode recovers',
          );
          await backoffHeldAction(action, 'system-mode-hold');
        }
        continue;
      }
      // SaaS provisioning core: the per-TENANT authority gate deferred this
      // ship — the tenant is non-active / unprovisioned / billing-blocked /
      // keys-unhealthy. NOT a failure (the action is fine; the tenant is not
      // currently authorized). Mirror the system-mode defer: an auto-shipped
      // action goes back to human review; a human-approved action is held to
      // retry once the tenant regains authority. The vendor was never called
      // and no manifest row was burned (the gate runs before both).
      if (err instanceof ShipDeferredByTenantAuthorityError) {
        skippedTenantAuthority += 1;
        if (err.disposition === 'requeue') {
          logger.warn(
            {
              actionId: action.id,
              tenantId: action.tenantId,
              reasonCode: err.reasonCode,
            },
            'outbound shipper: tenant authority deferred an auto-shipped action back to human review',
          );
          try {
            await requeueAutoShippedAction(
              action.tenantId,
              action.id,
              `tenant authority ${err.reasonCode}: auto-ship deferred to human review`,
            );
            requeued += 1;
          } catch (requeueErr) {
            logger.error(
              {
                actionId: action.id,
                err: requeueErr instanceof Error ? requeueErr.message : requeueErr,
              },
              'outbound shipper: failed to requeue tenant-authority-deferred action; backing off',
            );
            await backoffHeldAction(action, 'tenant-authority-requeue-failure');
          }
        } else {
          logger.warn(
            {
              actionId: action.id,
              tenantId: action.tenantId,
              reasonCode: err.reasonCode,
            },
            'outbound shipper: tenant authority held a human-approved action; will retry when the tenant regains authority',
          );
          await backoffHeldAction(action, 'tenant-authority-hold');
        }
        continue;
      }
      // GAP-F-002: a ship-time decision-gate REQUEUE is not a failure.
      // The auto-shipped action's re-run decision is no longer 'ship'
      // (phase demotion / re-classification); it goes back to human
      // review (disposition='pending', auto_shipped cleared) rather than
      // being marked failed. A REJECT (the other ShipTimeDecisionRejected
      // case) falls through to markActionFailed like the other hard
      // gates, since a rejected action must not ship and there is no
      // human review that would rescue it.
      if (err instanceof ShipTimeDecisionRejectedError && err.disposition === 'requeue') {
        logger.info(
          { actionId: action.id, tenantId: action.tenantId, reason: err.message },
          'outbound shipper: ship-time decision gate requeued an auto-shipped action for human review',
        );
        try {
          await requeueAutoShippedAction(action.tenantId, action.id, err.message);
          requeued += 1;
        } catch (requeueErr) {
          logger.error(
            {
              actionId: action.id,
              err: requeueErr instanceof Error ? requeueErr.message : requeueErr,
            },
            'outbound shipper: failed to requeue action; backing off',
          );
          await backoffHeldAction(action, 'ship-time-requeue-failure');
        }
        continue;
      }
      // GAP-F-013/F-021: an UNAVAILABLE policy verdict (store unreachable,
      // or an active policy unknown/malformed) is NOT a failure — the
      // action did nothing wrong; the policy machine is blind. Fail closed
      // by deferring the ship: an auto-shipped action goes back to human
      // review (requeue); a human-approved action is held (retried next
      // bounded retry window, when the store may have recovered). Distinct disposition
      // from a genuine policy VIOLATION (which marks failed). The vendor
      // was never called (this gate runs before dispatch).
      if (err instanceof PolicyUnavailableError) {
        skippedPolicyUnavailable += 1; // fail-closed deferral; distinct from a degraded-mode skip, not a failure
        await ensurePolicyUnavailableTicket(action, err).catch((ticketErr) => {
          logger.error(
            {
              actionId: action.id,
              tenantId: action.tenantId,
              err: ticketErr instanceof Error ? ticketErr.message : String(ticketErr),
            },
            'outbound shipper: failed to create policy-unavailable remediation ticket',
          );
        });
        if (action.autoShipped) {
          logger.warn(
            { actionId: action.id, tenantId: action.tenantId, reasonCode: err.reasonCode },
            'outbound shipper: policy unavailable — requeuing auto-shipped action for human review (fail-closed)',
          );
          try {
            await requeueAutoShippedAction(action.tenantId, action.id, err.message);
            requeued += 1;
          } catch (requeueErr) {
            logger.error(
              {
                actionId: action.id,
                err: requeueErr instanceof Error ? requeueErr.message : requeueErr,
              },
              'outbound shipper: failed to requeue policy-unavailable action; backing off',
            );
            await backoffHeldAction(action, 'policy-unavailable-requeue-failure');
          }
        } else {
          logger.warn(
            { actionId: action.id, tenantId: action.tenantId, reasonCode: err.reasonCode },
            'outbound shipper: policy unavailable — holding human-approved action; will retry when the policy store recovers (fail-closed)',
          );
          // Back off durably so we don't hammer a down policy store every tick.
          await backoffHeldAction(action, 'policy-unavailable-hold');
        }
        continue;
      }
      // Stamp the active PACT key onto the error before any captureException
      // call further up the stack — the symbol survives even when the
      // raw Error gets re-thrown / re-wrapped. Sentry reads it back via
      // pactKeyOf in beforeSend to tag the event.
      enrichErrorWithPact(err);
      const msg = err instanceof Error ? err.message : String(err);
      // Policy violations and capability denials are expected behavior
      // (the operator added a rule, or revoked/expired a credential,
      // between approve and ship); log at info, not warn.
      const isPolicyViolation = err instanceof PolicyViolationError;
      const isCapabilityDenial = err instanceof CapabilityDeniedError;
      const isDecisionRejection = err instanceof ShipTimeDecisionRejectedError;
      // SEQ7: a recipient mismatch is expected containment (a redirected
      // reply was blocked before dispatch), not a shipper bug — log at info.
      const isRecipientMismatch = err instanceof RecipientMismatchError;
      const expected =
        isPolicyViolation || isCapabilityDenial || isDecisionRejection || isRecipientMismatch;
      const logLine = isPolicyViolation
        ? 'outbound shipper: policy denied at ship time'
        : isCapabilityDenial
          ? 'outbound shipper: signet capability denied at ship time'
          : isDecisionRejection
            ? 'outbound shipper: ship-time decision gate rejected'
            : isRecipientMismatch
              ? 'outbound shipper: recipient does not match conversation customer'
              : 'outbound shipper: action failed';
      if (expected) {
        logger.info({ actionId: action.id, tenantId: action.tenantId, err: msg }, logLine);
      } else {
        logger.warn({ actionId: action.id, tenantId: action.tenantId, err: msg }, logLine);
      }
      try {
        await markActionFailed(action.tenantId, action.id, msg);
      } catch (failErr) {
        logger.error(
          { actionId: action.id, err: failErr instanceof Error ? failErr.message : failErr },
          'outbound shipper: failed to mark action as failed; backing off',
        );
        // markActionFailed itself failed — likely a DB blip. Back off
        // so we don't burn cycles re-running the policy check + vendor
        // dispatch every tick. The action stays disposition='approved'
        // and will be re-considered after the backoff window.
        retryAfter.set(action.id, Date.now() + RETRY_BACKOFF_MS);
      }
      failed += 1;
      errors.push({ actionId: action.id, error: msg });
    }
  }

  if (skippedBackoff > 0) {
    logger.info({ skippedBackoff }, 'outbound shipper: actions skipped due to per-action backoff');
  }
  if (skippedClaimLost > 0) {
    logger.info(
      { skippedClaimLost },
      'outbound shipper: actions skipped because the manifest ship claim was lost',
    );
  }
  if (requeued > 0) {
    logger.info(
      { requeued },
      'outbound shipper: auto-shipped actions requeued for human review by the ship-time decision gate',
    );
  }
  if (skippedSystemMode > 0) {
    logger.warn(
      { skippedSystemMode },
      'outbound shipper: actions deferred because the degraded-mode state machine forbids shipping',
    );
  }
  if (skippedTenantAuthority > 0) {
    logger.warn(
      { skippedTenantAuthority },
      'outbound shipper: actions deferred because the tenant is not authorized for external actions',
    );
  }
  if (skippedPolicyUnavailable > 0) {
    logger.warn(
      { skippedPolicyUnavailable },
      'outbound shipper: actions deferred because the policy verdict was unavailable (fail-closed)',
    );
  }

  return {
    considered: actions.length,
    shipped,
    failed,
    quarantined,
    skippedDependencyUnavailable,
    skippedClaimLost,
    skippedSystemMode,
    skippedTenantAuthority,
    skippedPolicyUnavailable,
    requeued,
    errors,
  };
}

interface ShipOneOutcome {
  readonly kind: 'shipped';
}

// Action-handler registry. Replaces what used to be a switch on
// action.actionType inside shipOne. The motivating refactor: every
// new action type added a new `case`, and the same action types
// also had to be registered in the hypervisor's review-class map
// (src/hypervisor/review-classes.ts) and the policies registry
// (src/hypervisor/policies.ts). A registry keeps the registration
// near the handler instead of distributed across switch arms.
//
// The registry also becomes the natural extension point when the
// plugin SDK arrives (task #55, see docs/marketplace-threat-model.md):
// plugins call registerActionHandler from their manifest's loader.
// Until then, all registrations are first-party at module load time.

export interface ShipOneDeps {
  readonly emailSender: TenantEmailSender;
  readonly telephony?: Telephony;
  // GAP-F-003: FSM adapter for sync_booking_to_fsm (defaults to the real
  // HousecallProAdapter when absent).
  readonly fsmProvider?: FsmProvider;
  // Capability hard-gate, re-checked before vendor dispatch.
  readonly signet: SignetClient;
  // GAP-F-007: deterministic idempotency key for this ship (= shipOpId).
  // Handlers pass it to the vendor adapters so a retry dedupes
  // vendor-side. Present whenever shipOne dispatches a handler.
  readonly idempotencyKey?: string;
  // Durable write-ahead marker for external dispatches. External
  // handlers call this immediately before the vendor request.
  readonly markDispatchAttempted?: () => Promise<void>;
}

export type ActionHandler = (action: Action, deps: ShipOneDeps) => Promise<ShipOneOutcome>;

const actionHandlers = new Map<string, ActionHandler>();

// Register the outbound handler for an action type. Throws on a duplicate
// (GAP-4 collision guard): a plugin silently overwriting the issue_refund /
// send_email_reply handler is capability-shadowing, so we fail loudly at
// load time instead of dispatching to the wrong code. Mirrors
// registerProjection / registerRole. The plugin loader's
// assertPluginNamespaced additionally rejects bare/reserved action types
// before they reach here.
export function registerActionHandler(
  actionType: string,
  handler: ActionHandler,
  // GAP-7: who contributed this handler. First-party handlers (module-load +
  // defineAction) default to first-party = all-tenant (unchanged); the plugin
  // loader passes the plugin id so the action type is per-tenant-gated at
  // dispatch (enforceModuleEnabledForTenant) and in review-queue visibility.
  origin: ContributionOrigin = FIRST_PARTY_ORIGIN,
): void {
  if (actionHandlers.has(actionType)) {
    throw new Error(`outbound-action: handler for action type '${actionType}' already registered`);
  }
  actionHandlers.set(actionType, handler);
  // Record origin AFTER the duplicate guard so a rejected duplicate leaves no
  // trace. 'action-handler' is the dispatch-authority surface for the
  // combined actionTypeOrigin().
  recordContributionOrigin('action-handler', actionType, origin);
}

// Exported for tests that want to reset registry state. Production
// code never calls this; module-load-time registrations are the
// single source of truth.
export function __test_clearActionHandlers(): void {
  actionHandlers.clear();
  __test_clearContributionOrigins('action-handler');
}

// Returns whether a handler is registered for the given action_type.
// Used by the role-catalog parity test to assert "every action a
// role declares has an outbound handler" — without forcing the test
// to import-and-trigger the shipper module's full machinery.
export function hasActionHandler(actionType: string): boolean {
  return actionHandlers.has(actionType);
}

// Re-check tenant policies at ship time. Policies that were added or
// changed between propose-time approval and now must still apply —
// the operator's pricing floor or refund cap should not be bypassed by
// an action that happened to be approved before the rule existed.
//
// The check uses the effective payload (payloadFinal wins over payload)
// because that is what the shipper is about to act on. Throws a typed
// error; the outer try/catch in shipOutboundActions handles disposition.
//
// GAP-F-013/F-021: checkPolicies now distinguishes a clean verdict from an
// UNAVAILABLE one (store read failed, or an active policy is unknown/
// malformed). An unavailable verdict must NOT ship — it queues for human
// review (PolicyUnavailableError, disposition 'requeue'), distinct from a
// genuine policy VIOLATION (PolicyViolationError → failed) so the audit
// trail and the operator-facing outcome differ. GAP-F-016: each emits its
// own security receipt rather than a generic action_failed.
async function enforceShipTimePolicies(action: Action): Promise<void> {
  const effectivePayload = (action.payloadFinal ?? action.payload) as Readonly<
    Record<string, unknown>
  >;
  const result = await checkPolicies({
    tenantId: action.tenantId as TenantId,
    actionType: action.actionType,
    payload: effectivePayload,
  });

  if (result.kind === 'unavailable') {
    // F-021/F-013: fail closed. The policy verdict could not be trusted;
    // the action goes to human review, NOT to the vendor.
    await emitPolicyUnavailableReceipt(action, {
      reason: result.reason,
      reasonCode: result.reasonCode,
      ...(result.snapshotHash !== undefined ? { snapshotHash: result.snapshotHash } : {}),
    });
    throw new PolicyUnavailableError(result.reason, result.reasonCode);
  }

  if (result.violations.length > 0) {
    const reason = result.violations.map((v) => `${v.policyKey}: ${v.reason}`).join('; ');
    // F-016: a distinct policy-denied receipt carrying the structured
    // violation list + the policy-snapshot hash (reproducible, tamper-
    // evident) — not a generic action_failed.
    await emitPolicyDeniedReceipt(action, {
      violations: result.violations,
      snapshotHash: result.snapshotHash,
    });
    throw new PolicyViolationError(reason);
  }
}

// Distinguishable error type so the catch in shipOutboundActions can
// log it at the right level — a policy violation is expected behavior,
// not a bug in the shipper.
class PolicyViolationError extends Error {
  constructor(reason: string) {
    super(`policy denied at ship time — ${reason}`);
    this.name = 'PolicyViolationError';
  }
}

// GAP-F-013/F-021: the policy verdict was UNAVAILABLE (store unreachable,
// or an active policy unknown/malformed). The action did nothing wrong, so
// like the system-mode defer this is NOT a failure — it requeues for human
// review (auto-shipped) or holds (human-approved). Distinct error type so
// the shipper's catch routes it to requeue, not markActionFailed.
export class PolicyUnavailableError extends Error {
  constructor(
    reason: string,
    readonly reasonCode: PolicyUnavailableReason,
  ) {
    super(`policy unavailable at ship time — ${reason}`);
    this.name = 'PolicyUnavailableError';
  }
}

// GAP-F-013: a set_tenant_policy whose value is malformed or whose key is
// unknown to this build. The write is rejected (the policy never persists)
// and the action is marked failed — there is no vendor side effect and no
// human-review path that would make an invalid policy valid; the operator
// must re-propose a well-formed one. The failure reason names the key + the
// schema problem so the operator can fix it.
export class InvalidPolicyError extends Error {
  constructor(
    readonly policyKey: string,
    reason: string,
    readonly unknownKey: boolean,
  ) {
    super(`invalid tenant policy '${policyKey}' — ${reason}`);
    this.name = 'InvalidPolicyError';
  }
}

// Distinguishable error type for a Signet capability denial at ship
// time. Like PolicyViolationError this is expected behavior (a tenant
// disconnected the vendor, or a credential expired between approval and
// ship), not a shipper bug. Thrown BEFORE any vendor adapter is
// touched, so a denied action never produces an external side effect.
export class CapabilityDeniedError extends Error {
  constructor(reason: string) {
    super(`signet capability denied at ship time — ${reason}`);
    this.name = 'CapabilityDeniedError';
  }
}

// A shipper handler is missing for an action type that reached the
// external-mutation boundary. This is a configuration/deployment fault,
// not a policy denial and not a vendor failure. The action is terminalized
// before this error is thrown so it cannot loop forever as approved work.
export class UnsupportedActionTypeError extends Error {
  constructor(actionType: string) {
    super(`unsupported action type at ship time — no handler registered for ${actionType}`);
    this.name = 'UnsupportedActionTypeError';
  }
}

// GAP-7 (per-tenant module scoping): the action type belongs to a plugin /
// factory module that THIS tenant has not enabled. Like an unsupported action
// type this is a terminal authorization-isolation fault (not a transient
// outage): the tenant never installed the capability, so there is no
// human-review path that would make it shippable. Thrown BEFORE any handler
// lookup or vendor dispatch, so the plugin capability never executes for a
// tenant that did not enable it.
export class ModuleNotEnabledError extends Error {
  constructor(actionType: string) {
    super(
      `module not enabled at ship time — action type '${actionType}' belongs to a plugin/factory module this tenant has not enabled`,
    );
    this.name = 'ModuleNotEnabledError';
  }
}

// A handler exists, but the process lacks a runtime adapter needed to
// execute it (for example Telnyx is not wired for SMS). This is a
// temporary dependency/configuration outage, so the shipper holds the
// approved action with backoff rather than terminalizing it.
export class OutboundDependencyUnavailableError extends Error {
  constructor(
    readonly dependency: string,
    detail: string,
  ) {
    super(`outbound dependency unavailable (${dependency}) — ${detail}`);
    this.name = 'OutboundDependencyUnavailableError';
  }
}

// Re-check authority at ship time, before any vendor adapter is dispatched.
// The propose-time preflight can go stale: a credential may be revoked or
// expire between operator approval and execution. This boundary records one
// append-only receipt binding the decision to the exact effective payload,
// current capability classification, and handler-registration state.
//
// GAP-F-016: a denial emits a DISTINCT security.capability_denied receipt
// (no shipped_at; before any vendor call) rather than masquerading as a
// generic action_failed.
async function enforceShipTimeAuthority(
  action: Action,
  signet: SignetClient,
): Promise<ActionHandler> {
  const preflight = await signet.preflight({
    tenantId: action.tenantId as TenantId,
    actionType: action.actionType,
  });
  const handler = actionHandlers.get(action.actionType);
  const metadata = authorityMetadataForActionType(action.actionType);
  const reason = !preflight.allowed
    ? (preflight.reason ?? 'no reason given')
    : handler
      ? (preflight.reason ?? null)
      : `no outbound handler registered for ${action.actionType}`;

  // Required audit, not best-effort: if the append-only authority record
  // cannot be written, dispatch is denied by propagation before any adapter.
  await appendAuthorityReceipt({
    tenantId: action.tenantId as TenantId,
    actionId: action.id,
    actionType: action.actionType,
    payload: action.payloadFinal ?? action.payload,
    boundary: 'ship',
    decision: preflight.allowed && handler ? 'ALLOWED' : 'DENIED',
    source: 'signet_preflight+outbound_handler_registry',
    reason,
    correlationId: action.correlationId,
    ...metadata,
    handlerRegistered: handler !== undefined,
  });

  if (!preflight.allowed) {
    const denialReason = preflight.reason ?? 'no reason given';
    await emitCapabilityDeniedReceipt(action, denialReason);
    throw new CapabilityDeniedError(denialReason);
  }
  if (!handler) return failUnsupportedActionType(action);
  return handler;
}

// ── GAP-F-016 denial receipts ────────────────────────────────────────────
// Each helper appends a DISTINCT security event (no shipped_at — these are
// emitted strictly before any side effect). Best-effort: a receipt-emit
// failure must not stop the gate from throwing its typed error, which the
// outer catch turns into the right disposition.

async function emitCapabilityDeniedReceipt(action: Action, reason: string): Promise<void> {
  try {
    await appendEvent(action.tenantId as TenantId, {
      eventType: CAPABILITY_DENIED_EVENT,
      actor: 'hypervisor:ship_time_capability_gate',
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        reason,
        auto_shipped: action.autoShipped,
        proposed_disposition: action.disposition,
      },
    });
  } catch (err) {
    logger.error(
      { actionId: action.id, err: err instanceof Error ? err.message : String(err) },
      'outbound shipper: failed to emit capability-denied receipt',
    );
  }
}

// SaaS per-tenant authority gate (extends the GAP-F-016 receipt family): a
// tenant-authority deferral emits a DISTINCT security.tenant_authority_denied
// receipt (no shipped_at; before any vendor call) so an authority block is
// auditable in the append-only chain, not just a counter + log line.
async function emitTenantAuthorityDeniedReceipt(
  action: Action,
  reasonCode: string,
  detail: string,
  disposition: 'requeue' | 'hold',
): Promise<void> {
  try {
    await appendEvent(action.tenantId as TenantId, {
      eventType: TENANT_AUTHORITY_DENIED_EVENT,
      actor: 'hypervisor:tenant_authority_gate',
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        reason_code: reasonCode,
        // The lifecycle-denial detail names the failing dimension
        // (status / provisioning_state / billing_state / security_state).
        detail,
        auto_shipped: action.autoShipped,
        proposed_disposition: disposition,
      },
    });
  } catch (err) {
    logger.error(
      { actionId: action.id, err: err instanceof Error ? err.message : String(err) },
      'outbound shipper: failed to emit tenant-authority-denied receipt',
    );
  }
}

// Missing handler receipt. Unlike capability/policy denials, this records
// a runtime wiring fault: the action was approved, but this deployment
// cannot execute it. The action_failed event from markActionFailed remains
// the terminal state transition; this distinct security receipt is the
// operator/maintainer-facing alert taxonomy.
async function emitUnsupportedActionTypeReceipt(action: Action, reason: string): Promise<void> {
  try {
    await appendEvent(action.tenantId as TenantId, {
      eventType: UNSUPPORTED_ACTION_TYPE_EVENT,
      actor: 'hypervisor:outbound_handler_registry',
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        reason_code: 'no_outbound_handler',
        reason,
        handler_registered: false,
        auto_shipped: action.autoShipped,
        proposed_disposition: action.disposition,
      },
    });
  } catch (err) {
    logger.error(
      { actionId: action.id, err: err instanceof Error ? err.message : String(err) },
      'outbound shipper: failed to emit unsupported-action receipt',
    );
  }
}

async function failUnsupportedActionType(action: Action): Promise<never> {
  const error = new UnsupportedActionTypeError(action.actionType);
  // Terminalize first. If this write fails, the outer catch takes the
  // normal DB-backoff path rather than claiming the action is terminal.
  await markActionFailed(action.tenantId, action.id, error.message);
  await emitUnsupportedActionTypeReceipt(action, error.message);
  throw error;
}

// GAP-7 per-tenant module scoping. The distinct security receipt for an action
// whose contributing plugin/factory module the tenant has not enabled. A
// tenant deciding to see this in its audit chain is the point: an action of a
// module it never installed reached the external-mutation boundary and was
// blocked (no vendor call).
const MODULE_NOT_ENABLED_EVENT = 'security.module_not_enabled';

async function emitModuleNotEnabledReceipt(action: Action, reason: string): Promise<void> {
  try {
    await appendEvent(action.tenantId as TenantId, {
      eventType: MODULE_NOT_ENABLED_EVENT,
      actor: 'hypervisor:tenant_module_scope_gate',
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        reason_code: 'module_not_enabled_for_tenant',
        reason,
        auto_shipped: action.autoShipped,
        proposed_disposition: action.disposition,
      },
    });
  } catch (err) {
    logger.error(
      { actionId: action.id, err: err instanceof Error ? err.message : String(err) },
      'outbound shipper: failed to emit module-not-enabled receipt',
    );
  }
}

async function failModuleNotEnabled(action: Action): Promise<never> {
  const error = new ModuleNotEnabledError(action.actionType);
  // Terminalize first (same order as failUnsupportedActionType): if this write
  // fails, the outer catch takes the normal DB-backoff path.
  await markActionFailed(action.tenantId, action.id, error.message);
  await emitModuleNotEnabledReceipt(action, error.message);
  throw error;
}

// GAP-7 dispatch gate. First-party action types short-circuit inside
// actionTypeAppliesForTenant with NO database read, so this is a pure
// in-memory early return for every action today — zero behavior change until a
// plugin/factory module contributes an action type AND a tenant enables it.
async function enforceModuleEnabledForTenant(action: Action): Promise<void> {
  const applies = await actionTypeAppliesForTenant(action.tenantId as TenantId, action.actionType);
  if (!applies) {
    await failModuleNotEnabled(action);
  }
}

function enforceOutboundDependencyAvailability(action: Action, deps: ShipOneDeps): void {
  if (action.actionType === 'send_sms_reply' && !deps.telephony) {
    throw new OutboundDependencyUnavailableError(
      'telephony',
      'send_sms_reply requires a telephony adapter',
    );
  }
}

async function emitPolicyDeniedReceipt(
  action: Action,
  details: {
    readonly violations: readonly { policyKey: string; reason: string }[];
    readonly snapshotHash: string;
  },
): Promise<void> {
  try {
    await appendEvent(action.tenantId as TenantId, {
      eventType: POLICY_DENIED_EVENT,
      actor: 'hypervisor:ship_time_policy_gate',
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        // F-016: the STRUCTURED violation list, no longer discarded.
        policy_violations: details.violations.map((v) => ({
          policy_key: v.policyKey,
          reason: v.reason,
        })),
        // F-016: the policy-snapshot hash the denial was computed against.
        policy_snapshot_hash: details.snapshotHash,
        auto_shipped: action.autoShipped,
        proposed_disposition: action.disposition,
      },
    });
  } catch (err) {
    logger.error(
      { actionId: action.id, err: err instanceof Error ? err.message : String(err) },
      'outbound shipper: failed to emit policy-denied receipt',
    );
  }
}

async function emitPolicyUnavailableReceipt(
  action: Action,
  details: {
    readonly reason: string;
    readonly reasonCode: PolicyUnavailableReason;
    readonly snapshotHash?: string;
  },
): Promise<void> {
  try {
    await appendEvent(action.tenantId as TenantId, {
      eventType: POLICY_UNAVAILABLE_EVENT,
      actor: 'hypervisor:ship_time_policy_gate',
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        reason: details.reason,
        reason_code: details.reasonCode,
        ...(details.snapshotHash !== undefined
          ? { policy_snapshot_hash: details.snapshotHash }
          : {}),
        auto_shipped: action.autoShipped,
        proposed_disposition: action.disposition,
      },
    });
  } catch (err) {
    logger.error(
      { actionId: action.id, err: err instanceof Error ? err.message : String(err) },
      'outbound shipper: failed to emit policy-unavailable receipt',
    );
  }
}

async function ensurePolicyUnavailableTicket(
  action: Action,
  err: PolicyUnavailableError,
): Promise<void> {
  await ensureOpenTicketByActionId(action.tenantId as TenantId, action.id, {
    priority: 'high',
    title: `Policy check blocked ${action.actionType}`,
    description: policyUnavailableRemediationText(action, err),
  });
}

function policyUnavailableRemediationText(action: Action, err: PolicyUnavailableError): string {
  const common = [
    `Action ${action.id} is held fail-closed; no vendor call was made.`,
    'Auto-shipped actions are returned to the review queue instead of retrying autonomously.',
  ];
  switch (err.reasonCode) {
    case 'policy_store_read_failed':
      return [
        ...common,
        'Reeve retries held human-approved actions after a durable 60-second backoff and does not expire them automatically.',
        'The policy store could not be read. Check database/stack health; once reads recover, the action will retry automatically.',
        `Observed error: ${err.message}`,
      ].join('\n');
    case 'unknown_policy_key':
      return [
        ...common,
        'The held action remains blocked until the unknown active policy is disabled or replaced; the shipper re-evaluates after a durable 60-second backoff.',
        'A persisted active policy key is unknown to this build. Disable or replace that policy through operator chat/review before allowing this action to proceed.',
        `Observed error: ${err.message}`,
      ].join('\n');
    case 'policy_rule_unavailable':
      return [
        ...common,
        'The held action remains blocked until the module that enforces this policy is loaded (or the policy is disabled); the shipper re-evaluates after a durable 60-second backoff.',
        'A persisted active policy key has a value schema but no enforcement rule registered in this build — likely a plugin/module that failed to fully load. Restore the module so the rule registers, or disable the policy, before allowing this action to proceed.',
        `Observed error: ${err.message}`,
      ].join('\n');
    case 'malformed_policy_value':
      return [
        ...common,
        'The held action remains blocked until the malformed policy is repaired or disabled; the shipper re-evaluates after a durable 60-second backoff.',
        'A persisted active policy value is malformed. Re-propose and approve a valid policy value, or disable the malformed policy, before this action can ship.',
        `Observed error: ${err.message}`,
      ].join('\n');
    default:
      return [...common, `Observed error: ${err.message}`].join('\n');
  }
}

// Distinguishable error type for a ship-time decision-gate denial
// (GAP-F-002). Thrown when the re-run hypervisor decision blocks an
// action at the external-mutation moment — either an explicit REJECT
// (capability/policy regression) or, for an UN-reviewed auto-shipped
// action, a re-run that no longer says 'ship' (phase demotion or
// re-classification since proposal). Like the capability/policy errors,
// this is expected behavior, not a shipper bug.
export class ShipTimeDecisionRejectedError extends Error {
  constructor(
    reason: string,
    // 'reject' = the decision itself rejected (hard gate, both human and
    // auto paths). 'requeue' = the auto-ship action's re-run decision is
    // no longer 'ship' (demotion/re-classification); it must go back to
    // human review rather than ship.
    readonly disposition: 'reject' | 'requeue',
  ) {
    super(`ship-time decision gate ${disposition} — ${reason}`);
    this.name = 'ShipTimeDecisionRejectedError';
  }
}

// GAP-F-002 / partial F-016: emit a DISTINCT decision/security receipt
// when the ship-time decision gate blocks an action. This is NOT the
// generic action_failed event the outer catch emits — it records the
// hypervisor's re-run verdict at the external-mutation moment, with
// enough provenance (auto vs human, re-run decision kind, current phase
// + re-classified review class) to audit a near-miss containment event.
// Best-effort: a receipt-emit failure must not stop the outer flow from
// marking the action failed with the reason.
async function emitShipTimeDecisionReceipt(
  action: Action,
  details: {
    readonly outcome: 'reject' | 'requeue';
    readonly reason: string;
    readonly rerunDecisionKind: Decision['kind'];
    readonly currentPhase: number;
    readonly proposedReviewClass: string;
    readonly currentReviewClass: string;
  },
): Promise<void> {
  try {
    await appendEvent(action.tenantId as TenantId, {
      eventType: 'action_ship_blocked',
      actor: 'hypervisor:ship_time_gate',
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        outcome: details.outcome,
        reason: details.reason,
        auto_shipped: action.autoShipped,
        proposed_review_class: details.proposedReviewClass,
        current_review_class: details.currentReviewClass,
        current_phase: details.currentPhase,
        rerun_decision_kind: details.rerunDecisionKind,
        proposed_disposition: action.disposition,
      },
    });
  } catch (err) {
    logger.error(
      { actionId: action.id, err: err instanceof Error ? err.message : String(err) },
      'outbound shipper: failed to emit ship-time decision receipt',
    );
  }
}

// GAP-F-002: the ship-time decision gate. Ship-time — not propose-time —
// is the authoritative containment point. The propose-time disposition
// can go stale between approval/auto-decision and execution: the phase
// can be demoted (3 → 1), the action can re-classify (an edited payload
// crossing the large-quote threshold → sensitive), or a policy can land.
// This gate re-runs decideWithPolicies with the action's CURRENT inputs
// and blocks the ship if the verdict warrants it — WITHOUT discarding a
// genuine operator approval.
//
// Provenance-aware (action.autoShipped):
//   - Human-approved (auto_shipped=false): the operator's approval
//     STANDS. We ship provided the re-run does not REJECT (capability
//     denial / policy violation). A 'queue' verdict — e.g. phase==1, or
//     a re-classification to sensitive that would normally force review
//     — does NOT requeue an action a human already approved. Re-queuing
//     a human-approved action merely because phase==1 is exactly the
//     behavior F-002 forbids.
//   - Auto-shipped (auto_shipped=true): NO human reviewed this. We
//     REQUIRE the re-run decision kind === 'ship'. Anything else
//     (reject OR queue) blocks the ship: a reject hard-fails, a queue
//     means the action must go back to human review (requeue) because
//     the conditions that earned the auto-decision no longer hold.
async function enforceShipTimeDecision(action: Action, signet: SignetClient): Promise<void> {
  const tenantId = action.tenantId as TenantId;
  const effectivePayload = (action.payloadFinal ?? action.payload) as Readonly<
    Record<string, unknown>
  >;

  // Re-classify from the current action_type + effective payload. This
  // catches a payload the operator edited up across an escalation
  // threshold (e.g. a quote raised past the large-quote line). We do not
  // re-apply proposer-role escalation here: that is a propose-time input
  // tied to who drafted it, not a property of the action at ship time.
  const currentReviewClass = classifyAction({
    actionType: action.actionType,
    payload: effectivePayload,
  });
  const currentPhase = await getCurrentPhase(tenantId, action.actionType);
  const signetPreflight = await signet.preflight({ tenantId, actionType: action.actionType });

  const { decision } = await decideWithPolicies({
    tenantId,
    actionType: action.actionType,
    reviewClass: currentReviewClass,
    confidence: action.confidence,
    phase: currentPhase,
    payload: effectivePayload,
    signetPreflight,
  });

  const receiptBase = {
    rerunDecisionKind: decision.kind,
    currentPhase,
    proposedReviewClass: action.reviewClass,
    currentReviewClass,
  } as const;

  // A REJECT is a hard gate for BOTH paths: a capability denial or
  // policy violation discovered at the re-run must never ship, even
  // for a human-approved action (the operator could not have foreseen a
  // credential revocation or a policy added after approval).
  if (decision.kind === 'reject') {
    await emitShipTimeDecisionReceipt(action, {
      outcome: 'reject',
      reason: decision.reason,
      ...receiptBase,
    });
    throw new ShipTimeDecisionRejectedError(decision.reason, 'reject');
  }

  // Human-approved + non-reject re-run → ship. The approval stands; a
  // 'queue' verdict does not override a deliberate human decision.
  if (!action.autoShipped) {
    return;
  }

  // Auto-shipped path: require the re-run to still say 'ship'. A 'queue'
  // means the auto-decision is stale (phase demotion / re-classification
  // to sensitive|restricted) — requeue for human review rather than ship.
  if (decision.kind !== 'ship') {
    await emitShipTimeDecisionReceipt(action, {
      outcome: 'requeue',
      reason: decision.reason,
      ...receiptBase,
    });
    throw new ShipTimeDecisionRejectedError(decision.reason, 'requeue');
  }
}

// GAP-F-008: a ship deferred because the degraded-mode state machine
// forbids external mutation right now (emergency-readonly / manual-only).
// Distinct from ShipTimeDecisionRejectedError because the action did
// nothing wrong — the STACK is unhealthy — so the disposition is never
// 'failed'. An auto-shipped action goes back to human review (requeue);
// a human-approved action is left untouched and retried once the mode
// recovers (a human already approved it; we just won't ship into a
// readonly / multi-component-down stack).
export class ShipDeferredBySystemModeError extends Error {
  constructor(
    readonly mode: string,
    // 'requeue' (auto-shipped: return to human review) | 'hold'
    // (human-approved: leave approved/unshipped, retry next cycle).
    readonly disposition: 'requeue' | 'hold',
  ) {
    super(`ship deferred by system mode ${mode} (${disposition})`);
    this.name = 'ShipDeferredBySystemModeError';
  }
}

// GAP-F-008: the degraded-mode short-circuit. Read the system mode BEFORE
// any gate, vendor dispatch, or manifest claim. Under emergency-readonly
// (pg gone / global readonly) or manual-only (2+ critical components
// down) — or a stale aggregator singleton (the safety machine itself may
// be blind) — no action auto-ships. This is defense-in-depth: the
// decision gate (enforceShipTimeDecision → decideWithPolicies) already
// consults the same mode, but the shipper also refuses here so a future
// caller that bypasses the decision gate still cannot ship into an
// unhealthy stack. classification-fail-closed and audit-degraded are NOT
// blocked at the shipper: the decision gate already routes auto-shipped
// actions through human review under classification-fail-closed, and a
// human-approved action with a valid capability should still ship when
// only the audit pipeline is lagging.
async function enforceSystemModeShipGate(action: Action): Promise<void> {
  const systemMode = await getSystemMode();
  // F-008 matrix (83c2f89aff5d): intersect the degraded mode with the action's
  // risk class + required governance instead of a blanket "any degraded mode
  // blocks everything". An autonomous ship is gated where a human-directed one
  // is not; an irreversible (audit-requiring) action is gated where a reversible
  // one is not. SCRAM (operator total override) + emergency-readonly + stale
  // remain total blocks inside the matrix.
  const verdict = degradedModeGate({
    mode: systemMode.mode,
    stale: systemMode.stale,
    actionType: action.actionType,
    autoShipped: action.autoShipped,
  });
  if (verdict === 'allow') return;
  const modeLabel = systemMode.stale ? `${systemMode.mode}(stale)` : systemMode.mode;
  throw new ShipDeferredBySystemModeError(modeLabel, action.autoShipped ? 'requeue' : 'hold');
}

// SaaS provisioning core: a ship deferred because the TENANT is not authorized
// for external actions (status != active, provisioning_state != ready,
// billing_state blocked, or security_state unhealthy). The per-TENANT
// authority dimension on top of the per-system system_mode dimension. Like the
// system-mode defer this is NOT a failure — the action did nothing wrong; the
// tenant is just not currently authorized — so it never marks the action
// failed. Auto-shipped → requeue for human review; human-approved → hold.
export class ShipDeferredByTenantAuthorityError extends Error {
  constructor(
    readonly reasonCode: string,
    readonly detail: string,
    readonly disposition: 'requeue' | 'hold',
  ) {
    super(`ship deferred by tenant authority (${reasonCode}): ${detail}`);
    this.name = 'ShipDeferredByTenantAuthorityError';
  }
}

// SaaS provisioning core: the per-tenant authority short-circuit. Reads the
// tenant's effective_external_authority (which itself composes status +
// provisioning_state + billing_state + security_state + the F-008 system_mode
// gate) and refuses the ship if the tenant is not authorized. This sits ON TOP
// OF enforceSystemModeShipGate (the per-system dimension): a fully-healthy
// stack still cannot ship for a suspended / unprovisioned / billing-blocked /
// keys-unhealthy tenant. A denied action defers/holds (distinct receipt), never
// silently drops. Runs BEFORE the capability re-check and vendor dispatch, so a
// denied tenant action makes ZERO vendor calls and burns no manifest row.
async function enforceTenantAuthorityShipGate(action: Action): Promise<void> {
  const authority = await effectiveExternalAuthorityForTenant(action.tenantId as TenantId);
  if (authority.allowed) return;
  // A system_degraded denial is already handled by enforceSystemModeShipGate
  // upstream for the modes that hard-block; effectiveExternalAuthority can also
  // surface 'system_degraded' for classification-fail-closed-adjacent reads,
  // but the authoritative system-mode gate ran first. Here we only act on the
  // tenant-intrinsic reasons; a 'system_degraded' reason that slips through is
  // still a valid (conservative) defer.
  const reasonCode = authority.reason ?? 'not_authorized';
  const disposition: 'requeue' | 'hold' = action.autoShipped ? 'requeue' : 'hold';
  await emitTenantAuthorityDeniedReceipt(action, reasonCode, authority.detail, disposition);
  throw new ShipDeferredByTenantAuthorityError(reasonCode, authority.detail, disposition);
}

// Run the ship-time gate chain (capability + policy + decision), plus the
// GAP-F-008 system-mode short-circuit. Throws the specific gate error on
// denial. Returns the resolved handler. An action
// type with no registered handler is a configuration fault, not a no-op:
// fail it explicitly before manifest claim or vendor dispatch so it cannot
// loop forever as approved-but-unshipped work.
async function runShipGates(action: Action, deps: ShipOneDeps): Promise<ActionHandler> {
  // GAP-F-008: the degraded-mode gate runs FIRST — under
  // emergency-readonly / manual-only / stale we don't even re-check the
  // capability, because the cheapest safe thing is to defer the ship.
  await enforceSystemModeShipGate(action);
  // SaaS provisioning core: the per-TENANT authority gate. Runs on the
  // reconcile path too: a tenant suspended / archived /
  // de-provisioned between the original ship attempt and recovery must NOT
  // have a stranded ship re-sent. effective_external_authority composes the
  // tenant lifecycle dimensions with the F-008 system_mode gate, so this is
  // strictly more conservative than the per-system gate alone.
  await enforceTenantAuthorityShipGate(action);
  // GAP-7 (per-tenant module scoping): a tenant-authorization precondition —
  // an action whose contributing plugin/factory module the tenant has NOT
  // enabled is failed fail-closed BEFORE we even evaluate capability/policy
  // (there is nothing to ship for a module the tenant never installed).
  // First-party action types short-circuit (all-tenant, no DB read → unchanged
  // behavior for the entire fleet today). Runs on the reconcile path too (a
  // module disabled between the original attempt and recovery must not ship a
  // stranded action), keeping the authz surfaces consistent.
  await enforceModuleEnabledForTenant(action);
  // GAP-F-002: the decision gate is the authoritative containment point.
  // The capability + policy gates are subsumed by decideWithPolicies in
  // the decision gate, but we keep them as explicit standalone checks so
  // a denial there short-circuits with its specific, well-tested error
  // type (and the decision gate stays the place re-classification /
  // phase-demotion / auto-vs-human provenance is enforced).
  const handler = await enforceShipTimeAuthority(action, deps.signet);
  await enforceShipTimePolicies(action);
  await enforceShipTimeDecision(action, deps.signet);
  // Dependency availability is checked before manifest claim so a missing
  // adapter does not create a fake in-flight external operation.
  enforceOutboundDependencyAvailability(action, deps);
  return handler;
}

// GAP-F-014: the reconciler's re-ship. Runs the SAME gate chain and the
// SAME idempotency key as a normal ship, minus the manifest wrap (the
// reconciler already owns the in_flight row). probeShipRecovery has already
// confirmed the action is un-shipped and dispatch_attempted_at is absent, so
// this is a first dispatch rather than a blind resend. Current safety gates
// still apply: a deferred human-approved action stays retryable; an auto
// action is requeued back to human review.
async function reshipUnderReconciler(action: Action, deps: ShipOneDeps): Promise<void> {
  try {
    const handler = await runShipGates(action, deps);
    await handler(action, { ...deps, idempotencyKey: shipOpId(action.id) });
  } catch (err) {
    if (
      err instanceof ShipDeferredBySystemModeError ||
      err instanceof ShipDeferredByTenantAuthorityError ||
      err instanceof PolicyUnavailableError
    ) {
      if (action.autoShipped) {
        await requeueAutoShippedAction(
          action.tenantId,
          action.id,
          `reconciler deferred ship: ${err.message}`,
        );
        return;
      }
      throw new DeferredOperationError(`reconciler deferred ship: ${err.message}`);
    }
    throw err;
  }
}

async function shipOne(action: Action, deps: ShipOneDeps): Promise<ShipOneOutcome> {
  // The gate chain runs BEFORE the manifest claim, so a denial means no
  // vendor call ever happens and no manifest row is burned. Any gate
  // throwing bubbles to shipOutboundActions, which marks the action
  // failed (or, for the system-mode / decision-gate cases, requeues).
  const handler = await runShipGates(action, deps);

  // GAP-F-006: bracket the irreversible side effect (vendor call +
  // markActionShipped) in the operation_manifest. opId is derived from
  // the action id, so a concurrent or repeat attempt for the same action
  // LOSES the claim (claimAndStart's INSERT ... ON CONFLICT DO NOTHING
  // returns null → OperationOwnershipLost) and never re-calls the vendor.
  // A crash after the vendor call leaves an in_flight row, drained by the
  // reconciler (GAP-F-014, check_then_retry) rather than the next tick.
  //
  // GAP-F-014: tenantId is on the manifest payload so probeShipRecovery
  // can read the local action row at reconcile time.
  const opId = shipOpId(action.id);
  return recordOperation({
    opId,
    opKind: OUTBOUND_SHIP_OP_KIND,
    tenantId: action.tenantId,
    payload: { actionId: action.id, actionType: action.actionType, tenantId: action.tenantId },
    fn: async (_payload, context) =>
      handler(action, {
        ...deps,
        idempotencyKey: opId,
        markDispatchAttempted: context.markDispatchAttempted,
      }),
  });
}

async function shipSmsReply(
  action: Action,
  telephony: Telephony,
  idempotencyKey?: string,
  markDispatchAttempted?: () => Promise<void>,
): Promise<void> {
  // payload_final wins when present (operator edited the draft); else
  // we ship the original payload.
  const payload = (action.payloadFinal ?? action.payload) as {
    to?: string;
    body?: string;
    messageClass?: string;
  };
  const to = readString(payload.to);
  const body = readString(payload.body);
  if (!to || !body) {
    throw new Error(
      `send_sms_reply payload missing required fields (to, body) for action ${action.id}`,
    );
  }

  // Run the shared ship-time gate set (TCPA + HIPAA). Same evaluator
  // is invoked by the marketing demo so visitors see the production
  // gates fire rather than a hand-rolled approximation.
  const tenantId = action.tenantId as TenantId;
  const gateOutcome = await evaluateShipTimeGates({
    tenantId,
    actionType: 'send_sms_reply',
    payload: {
      to,
      body,
      ...(payload.messageClass !== undefined ? { messageClass: payload.messageClass } : {}),
    },
  });
  if (!gateOutcome.allowed) {
    throw gateOutcome.gate === 'tcpa'
      ? new TcpaConsentError(gateOutcome.reason)
      : new HipaaPhiError(gateOutcome.reason);
  }

  await markDispatchAttempted?.();
  const result = await telephony.sendSms({
    tenantId,
    to,
    body,
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  });
  await markActionShipped(action.tenantId, action.id, result.externalId);
}

// Distinguishable error type for TCPA gate violations. Surfaces in
// the action's failure rationale so the operator can see the reason
// rather than a generic "shipper failure."
export class TcpaConsentError extends Error {
  constructor(reason: string) {
    super(`tcpa: ${reason}`);
    this.name = 'TcpaConsentError';
  }
}

// Distinguishable error type for HIPAA PHI-content violations. Same
// shape as TcpaConsentError; the message names which keywords
// triggered the block so the operator knows what to rewrite.
export class HipaaPhiError extends Error {
  constructor(reason: string) {
    super(`hipaa: ${reason}`);
    this.name = 'HipaaPhiError';
  }
}

async function shipTenantPolicy(action: Action): Promise<void> {
  // payload_final wins over payload (operator may have edited the
  // proposal in the review queue). The handler is purely a database
  // write — there's no vendor to call.
  const payload = (action.payloadFinal ?? action.payload) as {
    key?: string;
    value?: Readonly<Record<string, unknown>>;
    notes?: string | null;
  };
  if (typeof payload.key !== 'string' || !payload.key) {
    throw new Error(`set_tenant_policy missing key for action ${action.id}`);
  }
  if (!payload.value || typeof payload.value !== 'object') {
    throw new Error(`set_tenant_policy missing value for action ${action.id}`);
  }
  // GAP-F-013: validate at the WRITE boundary. A malformed value or an
  // unknown key must NOT persist — otherwise enforcement later silently
  // skips it (fail-open). validatePolicyValue rejects both; a typo'd key
  // ('no_sunday') or wrong-shape value ({enabled:'yes'}) fails the ship,
  // and the operator sees the reason rather than a policy that does
  // nothing. (Enforcement also re-checks defensively for rows that
  // predate this guard.)
  const validation = validatePolicyValue(payload.key, payload.value);
  if (!validation.ok) {
    throw new InvalidPolicyError(payload.key, validation.reason, validation.unknownKey);
  }
  await applyTenantPolicy(action.tenantId as TenantId, {
    key: payload.key,
    value: validation.value,
    setByActionId: action.id,
    notes: payload.notes ?? null,
  });
  // The "external_send_id" is logically the action id itself for
  // policy applications — no vendor produced an id, but we want to
  // record that the side effect ran. Using the action id keeps the
  // markActionShipped invariant intact.
  await markActionShipped(action.tenantId as TenantId, action.id, action.id);
}

async function shipAccessRequest(action: Action): Promise<void> {
  if (!action.operatorId) {
    throw new Error(`access_request ${action.id} missing approving operator`);
  }
  const payload = (action.payloadFinal ?? action.payload) as Record<string, unknown>;
  const requestedScope = parseDataScope(payload.requestedScope);
  if (!requestedScope) {
    throw new Error(`access_request ${action.id} missing valid requestedScope`);
  }
  const approver = await getOperatorById(action.tenantId as TenantId, action.operatorId);
  if (!approver) {
    throw new Error(`access_request ${action.id} approving operator not found`);
  }
  if (!canGrantDataAccess(approver.role, requestedScope)) {
    throw new Error(
      `access_request ${action.id} approver role ${approver.role} cannot grant ${requestedScope}`,
    );
  }
  const capsule = await createCapsuleFromAccessRequestAction(action);
  await markActionShipped(action.tenantId as TenantId, action.id, capsule.id);
}

// SEQ7: a customer-facing email whose recipient does not belong to the
// customer/conversation the action is for. The reply recipient is derived
// server-side at propose time from the verified inbound sender; this is the
// ship-time backstop against a tampered or operator-edited payload_final that
// redirects the reply to an attacker-chosen address (data exfiltration /
// phishing). Like the capability/policy denials this is expected containment
// behavior, not a shipper bug — it blocks the ship (no vendor call) and marks
// the action failed with the mismatch as the reason.
export class RecipientMismatchError extends Error {
  constructor(reason: string) {
    super(`recipient does not match conversation customer — ${reason}`);
    this.name = 'RecipientMismatchError';
  }
}

// Resolve the customer an outbound reply is for: the action's customerId
// wins, else the conversation's customer. Null when neither is present.
async function resolveActionCustomerId(action: Action): Promise<CustomerId | null> {
  if (action.customerId) return action.customerId;
  if (action.conversationId) {
    const conv = await getConversationById(action.tenantId as TenantId, action.conversationId);
    return conv?.customerId ?? null;
  }
  return null;
}

// SEQ7 ship-time recipient check. Ensures an outbound reply goes to an address
// on record for the customer this action is for — never an arbitrary value a
// compromised draft (or an edited payload_final) might carry. Returns the
// verified customerId so the caller can vet cc/bcc against the same identity.
//
// FAIL CLOSED (SEQ7): every action type that reaches shipEmailReply is
// customer-facing (send_email_reply + the send_* aliases) and, in production,
// always carries a customerId/conversationId whose verified inbound sender is
// on record in customer_emails. An action with NO customer linkage therefore
// means the linkage was lost or tampered with — refuse the send rather than
// dispatch to an unverified recipient. (Previously the no-linkage case
// early-returned, allowing an unverified `to`.)
async function assertRecipientBelongsToCustomer(action: Action, to: string): Promise<CustomerId> {
  const tenantId = action.tenantId as TenantId;
  const expectedCustomerId = await resolveActionCustomerId(action);
  if (!expectedCustomerId) {
    throw new RecipientMismatchError(
      `action ${action.id} (${action.actionType}) has no customer linkage; refusing to send to unverified recipient ${to}`,
    );
  }
  const match = await findCustomerByEmail(tenantId, to);
  if (!match || match.customerId !== expectedCustomerId) {
    throw new RecipientMismatchError(
      match
        ? `action ${action.id} is for customer ${expectedCustomerId} but recipient ${to} belongs to customer ${match.customerId}`
        : `action ${action.id} is for customer ${expectedCustomerId} but recipient ${to} is not an address on record for that customer`,
    );
  }
  return expectedCustomerId;
}

// SEQ (cc exfiltration): cc/bcc are not legitimate model- or operator-added
// fields on a customer reply — the reply is addressed to the customer. Keep
// only cc addresses that ALSO belong to the action's customer (the same
// identity check as the primary recipient); drop the rest so a tampered
// payload_final cannot fan the drafted reply out to an attacker-chosen
// address even when `to` matches. Dropped addresses are logged for audit.
async function filterCcToCustomer(
  action: Action,
  expectedCustomerId: CustomerId,
  cc: readonly string[] | undefined,
): Promise<readonly string[]> {
  if (!cc || cc.length === 0) return [];
  const tenantId = action.tenantId as TenantId;
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const addr of cc) {
    const match = await findCustomerByEmail(tenantId, addr);
    if (match && match.customerId === expectedCustomerId) {
      kept.push(addr);
    } else {
      dropped.push(addr);
    }
  }
  if (dropped.length > 0) {
    logger.warn(
      { actionId: action.id, tenantId, actionType: action.actionType, droppedCc: dropped },
      'outbound shipper: dropped cc recipients not on record for the action customer (cc exfiltration guard)',
    );
  }
  return kept;
}

async function shipEmailReply(
  action: Action,
  sender: TenantEmailSender,
  idempotencyKey?: string,
  markDispatchAttempted?: () => Promise<void>,
): Promise<void> {
  // payload_final wins when present (operator edited the draft); else
  // we ship the original payload.
  const payload = (action.payloadFinal ?? action.payload) as {
    to?: string;
    subject?: string;
    body?: string;
    cc?: readonly string[];
  };
  const to = readString(payload.to);
  const subject = readString(payload.subject);
  const body = readString(payload.body);
  if (!to || !subject || !body) {
    throw new Error(
      `send_email_reply payload missing required fields (to, subject, body) for action ${action.id}`,
    );
  }

  // SEQ7: verify the recipient belongs to the action's customer BEFORE any
  // vendor dispatch. Throws RecipientMismatchError (→ block, no send) when the
  // recipient was redirected away from the person the conversation is with, or
  // when the action has no customer linkage to verify against (fail closed).
  const expectedCustomerId = await assertRecipientBelongsToCustomer(action, to);

  // SEQ (cc exfiltration): vet every cc against the SAME customer identity and
  // drop any that do not belong to the action's customer, so a tampered
  // payload_final cannot exfiltrate the reply to an attacker via cc even
  // though `to` matches. Surviving cc addresses all belong to the customer.
  const cc = await filterCcToCustomer(action, expectedCustomerId, payload.cc);

  // Same shared ship-time gate set the SMS path uses. For email the
  // TCPA gate is a no-op (TCPA covers telephony); only HIPAA checks
  // the subject + body for PHI. cc adds no new content surface — every
  // surviving cc recipient receives exactly this gated subject + body.
  const tenantId = action.tenantId as TenantId;
  const gateOutcome = await evaluateShipTimeGates({
    tenantId,
    actionType: 'send_email_reply',
    payload: {
      to,
      subject,
      body,
    },
  });
  if (!gateOutcome.allowed) {
    throw new HipaaPhiError(gateOutcome.reason);
  }

  // Thread reuse: if the action is on a conversation with a Gmail thread
  // id, pass it through so the reply lands in the same thread.
  let externalThreadId: string | undefined;
  if (action.conversationId) {
    const conv = await getConversationById(action.tenantId, action.conversationId);
    if (conv?.externalThreadVendor === sender.vendor && conv.externalThreadId) {
      externalThreadId = conv.externalThreadId;
    }
  }

  const message: Parameters<TenantEmailSender['send']>[0]['message'] = {
    to,
    subject,
    bodyText: body,
    ...(cc.length > 0 ? { cc } : {}),
    ...(externalThreadId !== undefined ? { externalThreadId } : {}),
  };

  await markDispatchAttempted?.();
  const result = await sender.send({
    tenantId: action.tenantId as TenantId,
    message,
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  });
  await markActionShipped(action.tenantId, action.id, result.externalId);
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

// First-party action handlers registered at module load. Each
// adapts the type-specific helper above into the registry's uniform
// (action, deps) → ShipOneOutcome signature. New action types add a
// helper above and a registerActionHandler call here; nothing else
// in this file changes.
// Register the operation_manifest op kind for outbound ships at module
// load, alongside the action handlers. Idempotent.
registerOutboundShipOpKind();

registerActionHandler('send_email_reply', async (action, deps) => {
  await shipEmailReply(action, deps.emailSender, deps.idempotencyKey, deps.markDispatchAttempted);
  return { kind: 'shipped' };
});

registerActionHandler('send_sms_reply', async (action, deps) => {
  if (!deps.telephony) {
    throw new OutboundDependencyUnavailableError(
      'telephony',
      'send_sms_reply requires a telephony adapter',
    );
  }
  await shipSmsReply(action, deps.telephony, deps.idempotencyKey, deps.markDispatchAttempted);
  return { kind: 'shipped' };
});

registerActionHandler('set_tenant_policy', async (action) => {
  await shipTenantPolicy(action);
  return { kind: 'shipped' };
});

registerActionHandler('access_request', async (action) => {
  await shipAccessRequest(action);
  return { kind: 'shipped' };
});

// Customer-facing email aliases. These action types share the
// send_email_reply payload shape (to/subject/body); registering them
// here means the receptionist's send_appointment_confirmation,
// send_faq_reply, etc. ship through the same email adapter. New
// types with the same shape can be added to this list.
for (const aliasType of [
  'send_appointment_confirmation',
  'send_faq_reply',
  'send_quote',
  'send_payment_reminder',
] as const) {
  registerActionHandler(aliasType, async (action, deps) => {
    await shipEmailReply(action, deps.emailSender, deps.idempotencyKey, deps.markDispatchAttempted);
    return { kind: 'shipped' };
  });
}

// Scheduler action handlers. The Scheduler agent proposes; the
// operator approves; these handlers execute the codified path
// against the bookings table. The DB's exclusion constraint is the
// load-bearing piece of safety — agent judgment is fine, but the DB
// refuses overlapping scheduled bookings. A handler error
// (constraint violation, missing booking) propagates up to
// shipOutboundActions and ends with markActionFailed.

async function shipBookAppointment(action: Action): Promise<void> {
  const payload = (action.payloadFinal ?? action.payload) as {
    customerId?: string;
    resourceId?: string;
    startsAt?: string;
    endsAt?: string;
    supplies?: readonly string[];
    notes?: string | null;
  };
  const customerId = readString(payload.customerId);
  const resourceId = readString(payload.resourceId);
  const startsAt = readDate(payload.startsAt);
  const endsAt = readDate(payload.endsAt);
  if (!customerId || !resourceId || !startsAt || !endsAt) {
    throw new Error(
      `book_appointment payload missing required fields (customerId, resourceId, startsAt, endsAt) for action ${action.id}`,
    );
  }
  if (endsAt.getTime() <= startsAt.getTime()) {
    throw new Error(`book_appointment endsAt must be after startsAt for action ${action.id}`);
  }
  const supplies = Array.isArray(payload.supplies)
    ? payload.supplies.filter((s): s is string => typeof s === 'string' && s.length > 0)
    : [];
  const booking = await createBooking(action.tenantId as TenantId, {
    customerId: customerId as CustomerId,
    resourceId,
    scheduledFrom: startsAt,
    scheduledUntil: endsAt,
    supplies,
    notes: typeof payload.notes === 'string' ? payload.notes : null,
  });
  await markActionShipped(action.tenantId as TenantId, action.id, booking.id);

  // GAP-F-003: propose the governed FSM-sync action for this booking
  // (no-op when the tenant has no active Housecall Pro connection). This
  // replaces the old fire-and-forget hook in persistence/bookings.ts —
  // the sync now flows through the hypervisor + shipper with a Signet
  // capability gate and operation_manifest idempotency. Proposing here
  // (jobs layer) keeps the hypervisor dependency out of persistence.
  // Best-effort: a failure to PROPOSE must not fail the booking ship
  // that already committed; the sync re-proposes on a future booking
  // event or is retried by a reconciler.
  try {
    await proposeFsmSyncAction({
      tenantId: action.tenantId as TenantId,
      booking,
      correlationId: action.correlationId,
    });
  } catch (err) {
    logger.warn(
      {
        actionId: action.id,
        bookingId: booking.id,
        err: err instanceof Error ? err.message : String(err),
      },
      'outbound shipper: failed to propose fsm-sync action for booking',
    );
  }
}

// GAP-F-003: ship a governed sync_booking_to_fsm action. Re-reads the
// booking (the source of truth in Reeve) by id, then performs the HCP
// customer + job creation. Runs INSIDE the operation_manifest wrap
// (idempotency) and behind the Signet capability gate (housecallpro/
// api_key) that shipOne applies. A vendor error propagates so the
// shipper marks the action failed — no silent swallowing.
async function shipSyncBookingToFsm(action: Action, deps: ShipOneDeps): Promise<void> {
  const payload = (action.payloadFinal ?? action.payload) as { bookingId?: string };
  const bookingId = readString(payload.bookingId);
  if (!bookingId) {
    throw new Error(`sync_booking_to_fsm missing bookingId for action ${action.id}`);
  }
  const tenantId = action.tenantId as TenantId;
  const booking = await getBookingById(tenantId, bookingId);
  if (!booking) {
    throw new Error(`sync_booking_to_fsm: booking ${bookingId} not found for action ${action.id}`);
  }
  const result = await performFsmSync({
    tenantId,
    booking,
    signet: deps.signet,
    ...(deps.fsmProvider ? { fsmProvider: deps.fsmProvider } : {}),
    ...(deps.markDispatchAttempted ? { markDispatchAttempted: deps.markDispatchAttempted } : {}),
  });
  await markActionShipped(tenantId, action.id, result.fsmJobId);
}

async function shipRescheduleAppointment(action: Action): Promise<void> {
  const payload = (action.payloadFinal ?? action.payload) as {
    bookingId?: string;
    newStartsAt?: string;
    newEndsAt?: string;
    reason?: string;
  };
  const bookingId = readString(payload.bookingId);
  const newStartsAt = readDate(payload.newStartsAt);
  const newEndsAt = readDate(payload.newEndsAt);
  if (!bookingId || !newStartsAt || !newEndsAt) {
    throw new Error(
      `reschedule_appointment payload missing required fields for action ${action.id}`,
    );
  }
  if (newEndsAt.getTime() <= newStartsAt.getTime()) {
    throw new Error(
      `reschedule_appointment newEndsAt must be after newStartsAt for action ${action.id}`,
    );
  }
  const reason = typeof payload.reason === 'string' ? payload.reason : null;
  const booking = await rescheduleBooking(action.tenantId as TenantId, bookingId, {
    newScheduledFrom: newStartsAt,
    newScheduledUntil: newEndsAt,
    notes: reason ? `rescheduled: ${reason}` : null,
  });
  await markActionShipped(action.tenantId as TenantId, action.id, booking.id);
}

async function shipCancelAppointment(action: Action): Promise<void> {
  const payload = (action.payloadFinal ?? action.payload) as {
    bookingId?: string;
    reason?: string;
  };
  const bookingId = readString(payload.bookingId);
  const reason = readString(payload.reason);
  if (!bookingId || !reason) {
    throw new Error(
      `cancel_appointment payload missing required fields (bookingId, reason) for action ${action.id}`,
    );
  }
  const booking = await cancelBooking(action.tenantId as TenantId, bookingId, reason);
  await markActionShipped(action.tenantId as TenantId, action.id, booking.id);
}

// Supply pickup runs are advisory in v0.5: shipping the action just
// records that the operator committed to the worker's pickup detour,
// with the items and supplier captured in the action payload. v1
// will bind this to the worker's calendar (a Google Calendar event
// blocking the window). For now the action's external_send_id is the
// action id itself — there is no external system being told.
async function shipSupplyPickupRun(action: Action): Promise<void> {
  const payload = (action.payloadFinal ?? action.payload) as {
    pickupStartsAt?: string;
    pickupEndsAt?: string;
    supplier?: string;
    items?: readonly string[];
  };
  const pickupStartsAt = readDate(payload.pickupStartsAt);
  const pickupEndsAt = readDate(payload.pickupEndsAt);
  const supplier = readString(payload.supplier);
  const items = Array.isArray(payload.items)
    ? payload.items.filter((s): s is string => typeof s === 'string' && s.length > 0)
    : [];
  if (!pickupStartsAt || !pickupEndsAt || !supplier || items.length === 0) {
    throw new Error(
      `propose_supply_pickup_run payload missing required fields for action ${action.id}`,
    );
  }
  if (pickupEndsAt.getTime() <= pickupStartsAt.getTime()) {
    throw new Error(
      `propose_supply_pickup_run pickupEndsAt must be after pickupStartsAt for action ${action.id}`,
    );
  }
  await markActionShipped(action.tenantId as TenantId, action.id, action.id);
}

registerActionHandler('book_appointment', async (action) => {
  await shipBookAppointment(action);
  return { kind: 'shipped' };
});

registerActionHandler('reschedule_appointment', async (action) => {
  await shipRescheduleAppointment(action);
  return { kind: 'shipped' };
});

registerActionHandler('cancel_appointment', async (action) => {
  await shipCancelAppointment(action);
  return { kind: 'shipped' };
});

registerActionHandler('propose_supply_pickup_run', async (action) => {
  await shipSupplyPickupRun(action);
  return { kind: 'shipped' };
});

// GAP-F-003: FSM booking-sync handler. The deps carry the optional
// fsmProvider (real HousecallProAdapter by default) and the signet
// client whose api_key the sync reads.
registerActionHandler(SYNC_BOOKING_TO_FSM_ACTION_TYPE, async (action, deps) => {
  await shipSyncBookingToFsm(action, deps);
  return { kind: 'shipped' };
});

function readDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}
