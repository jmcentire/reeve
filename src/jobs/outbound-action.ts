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
import { HIPAA_COMPONENT_ID, detectPhiKeywords } from '../compliance/hipaa.js';
import { TCPA_COMPONENT_ID } from '../compliance/tcpa.js';
import type { CustomerId, TenantId } from '../domain/types.js';
import { checkPolicies } from '../hypervisor/policies.js';
import { logger } from '../observability/logger.js';
import {
  type Action,
  type ActionId,
  listShippableActions,
  markActionFailed,
  markActionShipped,
} from '../persistence/actions.js';
import { cancelBooking, createBooking, rescheduleBooking } from '../persistence/bookings.js';
import { getConversationById } from '../persistence/conversations.js';
import { getPhoneConsent } from '../persistence/customer-phones.js';
import { isComponentActive } from '../persistence/tenant-compliance.js';
import { applyTenantPolicy } from '../persistence/tenant-policies.js';

export interface ShipOutboundArgs {
  readonly emailSender: TenantEmailSender;
  // Optional — actions of type 'send_sms_reply' are skipped as
  // unsupported when no telephony adapter is provided. Lets the
  // shipper run in environments that haven't wired Telnyx yet.
  readonly telephony?: Telephony;
  // Soft cap on actions per cycle so a backlog doesn't monopolize the run.
  readonly limit?: number;
}

export interface ShipOutboundResult {
  readonly considered: number;
  readonly shipped: number;
  readonly failed: number;
  readonly skippedUnsupported: number;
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
  const actions = await listShippableActions(args.limit ?? 200);
  let shipped = 0;
  let failed = 0;
  let skippedUnsupported = 0;
  let skippedBackoff = 0;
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
        ...(args.telephony ? { telephony: args.telephony } : {}),
      });
      if (outcome.kind === 'shipped') shipped += 1;
      else if (outcome.kind === 'unsupported') skippedUnsupported += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Policy violations are expected behavior (the operator added a
      // rule between approve and ship); log at info, not warn.
      const isPolicyViolation = err instanceof PolicyViolationError;
      const logLine = isPolicyViolation
        ? 'outbound shipper: policy denied at ship time'
        : 'outbound shipper: action failed';
      if (isPolicyViolation) {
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

  return {
    considered: actions.length,
    shipped,
    failed,
    skippedUnsupported,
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

async function shipOne(action: Action, deps: ShipOneDeps): Promise<ShipOneOutcome> {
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
  return handler(action, deps);
}

async function shipSmsReply(action: Action, telephony: Telephony): Promise<void> {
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

  // TCPA gate: when the component is active for this tenant, look up
  // the recipient's consent state. 'revoked' rejects unconditionally
  // (any text after STOP is a violation). 'unknown' rejects only for
  // marketing-class messages — transactional replies on an existing
  // customer-initiated thread carry implied consent. The send_sms_reply
  // payload is transactional by default; marketing-classed sends carry
  // messageClass='marketing' explicitly.
  const tenantId = action.tenantId as TenantId;
  if (await isComponentActive(tenantId, TCPA_COMPONENT_ID)) {
    const consent = await getPhoneConsent(tenantId, to);
    const messageClass = payload.messageClass === 'marketing' ? 'marketing' : 'transactional';
    if (consent?.consentState === 'revoked') {
      throw new TcpaConsentError(`recipient ${to} has revoked SMS consent (TCPA); cannot send`);
    }
    if (messageClass === 'marketing' && consent?.consentState !== 'granted') {
      throw new TcpaConsentError(
        `recipient ${to} has not granted marketing SMS consent (TCPA); current state: ${consent?.consentState ?? 'no record'}`,
      );
    }
  }

  // HIPAA gate: when the component is active, the body cannot contain
  // PHI keywords. Clinical content over SMS is a Privacy-Rule
  // violation regardless of consent. Rejected messages surface in
  // the action's failure rationale; the operator receives the draft
  // and can either rewrite it (no clinical content) or handle the
  // patient interaction in a compliant channel.
  if (await isComponentActive(tenantId, HIPAA_COMPONENT_ID)) {
    const phi = detectPhiKeywords(body);
    if (phi.hasPhi) {
      throw new HipaaPhiError(
        `outbound SMS contains PHI keywords (${phi.matchedTerms.join(', ')}); HIPAA mode does not permit clinical content over SMS`,
      );
    }
  }

  const result = await telephony.sendSms({
    tenantId,
    to,
    body,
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

async function shipEmailReply(action: Action, sender: TenantEmailSender): Promise<void> {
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

  // HIPAA gate: email is technically more flexible than SMS (encrypted
  // patient portals exist), but plain Gmail is not a HIPAA-compliant
  // channel for clinical content. Same gate as SMS — if HIPAA active
  // and PHI keywords present, reject. Both subject and body are
  // checked; subject is the higher-leakage surface (visible in
  // notification previews).
  const tenantId = action.tenantId as TenantId;
  if (await isComponentActive(tenantId, HIPAA_COMPONENT_ID)) {
    const subjectPhi = detectPhiKeywords(subject);
    const bodyPhi = detectPhiKeywords(body);
    if (subjectPhi.hasPhi || bodyPhi.hasPhi) {
      const matched = [...new Set([...subjectPhi.matchedTerms, ...bodyPhi.matchedTerms])].sort();
      throw new HipaaPhiError(
        `outbound email contains PHI keywords (${matched.join(', ')}); HIPAA mode does not permit clinical content over email`,
      );
    }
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

  const result = await sender.send({ tenantId: action.tenantId as TenantId, message });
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
registerActionHandler('send_email_reply', async (action, deps) => {
  await shipEmailReply(action, deps.emailSender);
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
  await shipSmsReply(action, deps.telephony);
  return { kind: 'shipped' };
});

registerActionHandler('set_tenant_policy', async (action) => {
  await shipTenantPolicy(action);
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
    await shipEmailReply(action, deps.emailSender);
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
