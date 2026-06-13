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

import type { TenantEmailSender } from '../adapters/email/tenant-sender-interface.js';
import type { Telephony } from '../adapters/telephony/interface.js';
import { evaluateShipTimeGates } from '../compliance/ship-time-gates.js';
import { canGrantDataAccess, parseDataScope } from '../domain/privilege-context.js';
import type { CustomerId, TenantId } from '../domain/types.js';
import { checkPolicies } from '../hypervisor/policies.js';
import { logger } from '../observability/logger.js';
import {
  OperationOwnershipLost,
  recordOperation,
  registerOperation,
} from '../observability/operations/index.js';
import { enrichErrorWithPact, withPactKey } from '../observability/sentinel.js';
import {
  type Action,
  type ActionId,
  listShippableActions,
  markActionFailed,
  markActionShipped,
} from '../persistence/actions.js';
import { cancelBooking, createBooking, rescheduleBooking } from '../persistence/bookings.js';
import { getConversationById } from '../persistence/conversations.js';
import { createCapsuleFromAccessRequestAction } from '../persistence/operator-context-capsules.js';
import { getOperatorById } from '../persistence/operators.js';
import { applyTenantPolicy } from '../persistence/tenant-policies.js';
import type { SignetClient } from '../signet/interface.js';
import { getSignet } from '../signet/stub.js';

// GAP-F-006: op kind under which each irreversible outbound ship is
// recorded in the operation_manifest. The manifest's single-active-owner
// unique index (operation_manifest_active_op_idx on op_id) is the gate:
// a concurrent or repeat attempt for the same action LOSES the claim and
// never re-calls the vendor; a crash after the vendor call but before the
// local markActionShipped commit leaves an in_flight row that the
// reconciler (F-014) drains rather than the next OUTBOUND_CYCLE tick
// re-shipping a duplicate.
//
// Recovery is `quarantine` for now: until F-014 wires a real
// reconcile/check, a stranded in_flight ship goes to human review rather
// than being blindly re-executed. The idempotency keys threaded to the
// vendors (GAP-F-007) make a future idempotent_retry safe, but that is
// F-014's call to make.
export const OUTBOUND_SHIP_OP_KIND = 'reeve.outbound.action.ship';

// Stable op id for an action's ship. Doubles as the idempotency key
// passed to the vendor adapters — derived solely from the action id so a
// retry of the same action produces the same key.
export function shipOpId(actionId: ActionId): string {
  return `ship:${actionId}`;
}

let shipOpRegistered = false;

// Register the ship op kind. Idempotent — safe to call from module load
// AND from tests that reset the registry. recordOperation refuses to run
// for an unregistered kind, so this must happen before the first ship.
export function registerOutboundShipOpKind(): void {
  if (shipOpRegistered) return;
  registerOperation({
    opKind: OUTBOUND_SHIP_OP_KIND,
    // execute() is only reached by the reconciler under a non-quarantine
    // recovery. Our recovery is quarantine, so execute() is never called
    // in v0; we provide a loud refusal in case a future strategy change
    // forgets to supply a real re-ship path.
    execute: async () => {
      throw new Error(
        'reeve.outbound.action.ship: no reconciler execute() in v0 (recovery is quarantine until F-014)',
      );
    },
    recovery: { kind: 'quarantine' },
  });
  shipOpRegistered = true;
}

// Test-only: clear the registration so a test can re-register against a
// freshly cleared operation registry.
export function __test_resetOutboundShipOpRegistration(): void {
  shipOpRegistered = false;
}

export interface ShipOutboundArgs {
  readonly emailSender: TenantEmailSender;
  // Optional — actions of type 'send_sms_reply' are skipped as
  // unsupported when no telephony adapter is provided. Lets the
  // shipper run in environments that haven't wired Telnyx yet.
  readonly telephony?: Telephony;
  // Capability hard-gate at ship time. Defaults to the in-DB stub
  // singleton; tests inject their own client. Re-checked here (not
  // only at propose time) so a credential revoked between approval and
  // ship still blocks the vendor call.
  readonly signet?: SignetClient;
  // Soft cap on actions per cycle so a backlog doesn't monopolize the run.
  readonly limit?: number;
}

export interface ShipOutboundResult {
  readonly considered: number;
  readonly shipped: number;
  readonly failed: number;
  readonly skippedUnsupported: number;
  // GAP-F-006: actions whose ship claim was lost to a concurrent or
  // prior attempt (manifest single-active-owner). Not failures.
  readonly skippedClaimLost: number;
  readonly errors: ReadonlyArray<{ actionId: ActionId; error: string }>;
}

// Per-action backoff for the case where markActionFailed itself throws
// (DB partial failure: reads work, writes don't). Without this, the
// shipper picks the same action up every cycle, runs the full policy
// check + vendor dispatch, throws, fails to mark, and retries. Each
// retry burns DB reads and (if it gets that far) vendor calls. The
// backoff entry has the retry-after timestamp; checked at the top of
// each cycle. In-memory only — process restart clears, which matches
// the recovery model.
const RETRY_BACKOFF_MS = 60_000;
const retryAfter = new Map<ActionId, number>();

export async function shipOutboundActions(args: ShipOutboundArgs): Promise<ShipOutboundResult> {
  return withPactKey('src_jobs_outbound-action', () => shipOutboundActionsInner(args));
}

async function shipOutboundActionsInner(args: ShipOutboundArgs): Promise<ShipOutboundResult> {
  const signet = args.signet ?? getSignet();
  const actions = await listShippableActions(args.limit ?? 200);
  let shipped = 0;
  let failed = 0;
  let skippedUnsupported = 0;
  let skippedBackoff = 0;
  let skippedClaimLost = 0;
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
      });
      if (outcome.kind === 'shipped') shipped += 1;
      else if (outcome.kind === 'unsupported') skippedUnsupported += 1;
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
      const expected = isPolicyViolation || isCapabilityDenial;
      const logLine = isPolicyViolation
        ? 'outbound shipper: policy denied at ship time'
        : isCapabilityDenial
          ? 'outbound shipper: signet capability denied at ship time'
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

  return {
    considered: actions.length,
    shipped,
    failed,
    skippedUnsupported,
    skippedClaimLost,
    errors,
  };
}

interface ShipOneOutcome {
  readonly kind: 'shipped' | 'unsupported';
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
  // Capability hard-gate, re-checked before vendor dispatch.
  readonly signet: SignetClient;
  // GAP-F-007: deterministic idempotency key for this ship (= shipOpId).
  // Handlers pass it to the vendor adapters so a retry dedupes
  // vendor-side. Present whenever shipOne dispatches a handler.
  readonly idempotencyKey?: string;
}

export type ActionHandler = (action: Action, deps: ShipOneDeps) => Promise<ShipOneOutcome>;

const actionHandlers = new Map<string, ActionHandler>();

export function registerActionHandler(actionType: string, handler: ActionHandler): void {
  actionHandlers.set(actionType, handler);
}

// Exported for tests that want to reset registry state. Production
// code never calls this; module-load-time registrations are the
// single source of truth.
export function __test_clearActionHandlers(): void {
  actionHandlers.clear();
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
// error on violation; the outer try/catch in shipOutboundActions will
// mark the action failed with the policy reason.
async function enforceShipTimePolicies(action: Action): Promise<void> {
  const effectivePayload = (action.payloadFinal ?? action.payload) as Readonly<
    Record<string, unknown>
  >;
  const violations = await checkPolicies({
    tenantId: action.tenantId as TenantId,
    actionType: action.actionType,
    payload: effectivePayload,
  });
  if (violations.length > 0) {
    const reason = violations.map((v) => `${v.policyKey}: ${v.reason}`).join('; ');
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

// Re-check the Signet capability hard-gate at ship time, before any
// vendor adapter is dispatched. The propose-time preflight (in the
// agents) can go stale: a credential may be revoked or expire between
// operator approval and execution. F-001 scope is this capability
// re-check only; a full decide() re-run (phase/class/policy) is F-002.
async function enforceShipTimeCapability(action: Action, signet: SignetClient): Promise<void> {
  const preflight = await signet.preflight({
    tenantId: action.tenantId as TenantId,
    actionType: action.actionType,
  });
  if (!preflight.allowed) {
    throw new CapabilityDeniedError(preflight.reason ?? 'no reason given');
  }
}

async function shipOne(action: Action, deps: ShipOneDeps): Promise<ShipOneOutcome> {
  // Order matters: the capability hard-gate and policy gate both run
  // BEFORE the handler dispatch (and before the manifest claim), so a
  // denial here means no vendor call ever happens and no manifest row is
  // burned. Either gate throwing bubbles to shipOutboundActions, which
  // marks the action failed with the reason.
  await enforceShipTimeCapability(action, deps.signet);
  await enforceShipTimePolicies(action);
  const handler = actionHandlers.get(action.actionType);
  if (!handler) {
    // Unsupported action types stay 'approved' but un-shipped. They
    // surface here every cycle until either:
    //   (a) a future shipper handler is registered for the action type, or
    //   (b) the operator rejects them.
    // We log once per cycle so the backlog is visible without spamming.
    logger.warn(
      { actionId: action.id, actionType: action.actionType },
      'outbound shipper: no handler for action type',
    );
    return { kind: 'unsupported' };
  }

  // GAP-F-006: bracket the irreversible side effect (vendor call +
  // markActionShipped) in the operation_manifest. opId is derived from
  // the action id, so a concurrent or repeat attempt for the same action
  // LOSES the claim (claimAndStart's INSERT ... ON CONFLICT DO NOTHING
  // returns null → OperationOwnershipLost) and never re-calls the vendor.
  // A crash after the vendor call leaves an in_flight row, recognized as
  // already-attempted, so the next tick will not re-ship.
  const opId = shipOpId(action.id);
  return recordOperation({
    opId,
    opKind: OUTBOUND_SHIP_OP_KIND,
    tenantId: action.tenantId,
    payload: { actionId: action.id, actionType: action.actionType },
    fn: async () => handler(action, { ...deps, idempotencyKey: opId }),
  });
}

async function shipSmsReply(
  action: Action,
  telephony: Telephony,
  idempotencyKey?: string,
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
  await applyTenantPolicy(action.tenantId as TenantId, {
    key: payload.key,
    value: payload.value,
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

async function shipEmailReply(
  action: Action,
  sender: TenantEmailSender,
  idempotencyKey?: string,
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

  // Same shared ship-time gate set the SMS path uses. For email the
  // TCPA gate is a no-op (TCPA covers telephony); only HIPAA checks
  // the subject + body for PHI.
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
    ...(payload.cc && payload.cc.length > 0 ? { cc: payload.cc } : {}),
    ...(externalThreadId !== undefined ? { externalThreadId } : {}),
  };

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
  await shipEmailReply(action, deps.emailSender, deps.idempotencyKey);
  return { kind: 'shipped' };
});

registerActionHandler('send_sms_reply', async (action, deps) => {
  if (!deps.telephony) {
    logger.warn(
      { actionId: action.id },
      'outbound shipper: send_sms_reply skipped (no telephony adapter configured)',
    );
    return { kind: 'unsupported' };
  }
  await shipSmsReply(action, deps.telephony, deps.idempotencyKey);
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
    await shipEmailReply(action, deps.emailSender, deps.idempotencyKey);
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

function readDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}
