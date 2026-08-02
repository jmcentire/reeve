// Action persistence — the queued + dispositioned representation of
// every agent proposal. Reads and writes are scoped per tenant via RLS.
// The hypervisor decides ship/queue/reject; this module records the
// decision and tracks the operator's eventual disposition.

import {
  actionTypeAppliesForEnabledSet,
  actionTypeOrigin,
  isFirstPartyOrigin,
} from '../domain/contribution-origin.js';
import { actionCategoryFor, canViewActionForRole } from '../domain/operator-authority.js';
import type { ReviewClass } from '../domain/review-class.js';
import type { CustomerId, OperatorId, OperatorRole, TenantId } from '../domain/types.js';
import { getAuthPool } from './auth-pool.js';
import { emitAuthorityReceiptIn } from './authority-receipts.js';
import type { ConversationId } from './conversations.js';
import { emitEventIn } from './events.js';
import { withTenant } from './tenant-context.js';
import { listEnabledModules } from './tenant-module-enablement.js';

// GAP-7: the empty enabled-module set reused when a batch has no plugin-origin
// actions (the common, all-first-party case) so the visibility filter never
// allocates or queries in the unchanged path.
const NO_ENABLED_MODULES: ReadonlySet<string> = new Set();

declare const actionBrand: unique symbol;
export type ActionId = string & { readonly [actionBrand]: 'ActionId' };
export const actionId = (s: string): ActionId => s as ActionId;

export type ActionDisposition =
  | 'pending'
  | 'approved'
  | 'edited'
  | 'rejected'
  | 'shipped_auto'
  | 'failed'
  | 'unknown_outcome';

export type AgentRole =
  | 'receptionist'
  | 'scheduler'
  | 'pricing'
  | 'collections'
  | 'summarizer'
  | 'operator-facing';

export interface Action {
  readonly id: ActionId;
  readonly tenantId: TenantId;
  readonly proposedBy: AgentRole;
  readonly actionType: string;
  readonly reviewClass: ReviewClass;
  readonly confidence: number;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly rationale: Readonly<Record<string, unknown>>;
  readonly disposition: ActionDisposition;
  readonly payloadFinal: Readonly<Record<string, unknown>> | null;
  readonly operatorId: OperatorId | null;
  readonly decidedAt: Date | null;
  readonly customerId: CustomerId | null;
  readonly conversationId: ConversationId | null;
  readonly correlationId: string | null;
  // Operator the Logistics agent (or whichever role proposed) earmarked
  // to handle this work. NULL until routing has happened, or for action
  // categories where assignment doesn't apply (financial, policy,
  // restricted_op).
  readonly assignedOperatorId: OperatorId | null;
  readonly shippedAt: Date | null;
  readonly externalSendId: string | null;
  // GAP-F-002: ship-time provenance. true when the hypervisor decided
  // 'ship' with NO human in the loop (phase-2/3 auto path). false (the
  // default) when an operator approved/edited the action in the review
  // queue. The ship-time decision gate re-runs the hypervisor decision
  // and treats the two differently — a human-approved action ships
  // unless preflight/policy/decision REJECT; an auto-shipped action
  // ships only if the re-run decision is still 'ship'.
  readonly autoShipped: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly proposed_by: AgentRole;
  readonly action_type: string;
  readonly review_class: ReviewClass;
  readonly confidence: number;
  readonly payload: Record<string, unknown>;
  readonly rationale: Record<string, unknown>;
  readonly disposition: ActionDisposition;
  readonly payload_final: Record<string, unknown> | null;
  readonly operator_id: string | null;
  readonly decided_at: Date | null;
  readonly customer_id: string | null;
  readonly conversation_id: string | null;
  readonly correlation_id: string | null;
  readonly assigned_operator_id: string | null;
  readonly shipped_at: Date | null;
  readonly external_send_id: string | null;
  readonly auto_shipped: boolean;
  readonly created_at: Date;
  readonly updated_at: Date;
}

const ACTION_COLUMNS = `id, tenant_id, proposed_by, action_type, review_class, confidence,
        payload, rationale, disposition, payload_final,
        operator_id, decided_at, customer_id, conversation_id, correlation_id,
        assigned_operator_id, shipped_at, external_send_id, auto_shipped,
        created_at, updated_at`;

let failNextMarkActionShipped: Error | undefined;

// Test-only fault injection for the post-dispatch boundary: the vendor
// call has already happened, and the local shipped commit fails before
// it can record the external id.
export function __test_failNextMarkActionShipped(error: Error): void {
  failNextMarkActionShipped = error;
}

function rowToAction(row: Row): Action {
  return {
    id: actionId(row.id),
    tenantId: row.tenant_id as TenantId,
    proposedBy: row.proposed_by,
    actionType: row.action_type,
    reviewClass: row.review_class,
    confidence: row.confidence,
    payload: row.payload,
    rationale: row.rationale,
    disposition: row.disposition,
    payloadFinal: row.payload_final,
    operatorId: row.operator_id ? (row.operator_id as OperatorId) : null,
    decidedAt: row.decided_at,
    customerId: row.customer_id ? (row.customer_id as CustomerId) : null,
    conversationId: row.conversation_id ? (row.conversation_id as ConversationId) : null,
    correlationId: row.correlation_id,
    assignedOperatorId: row.assigned_operator_id ? (row.assigned_operator_id as OperatorId) : null,
    shippedAt: row.shipped_at,
    externalSendId: row.external_send_id,
    autoShipped: row.auto_shipped,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateActionArgs {
  readonly proposedBy: AgentRole;
  readonly actionType: string;
  readonly reviewClass: ReviewClass;
  readonly confidence: number;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly rationale?: Readonly<Record<string, unknown>>;
  readonly disposition?: ActionDisposition; // default 'pending'
  readonly customerId?: CustomerId | null;
  readonly conversationId?: ConversationId | null;
  readonly correlationId?: string | null;
  readonly assignedOperatorId?: OperatorId | null;
  // GAP-F-002: mark the action as auto-shipped (hypervisor decided
  // 'ship' with no human review). Only meaningful when disposition is a
  // shippable state ('approved'/'edited'). Defaults to false — every
  // human-reviewed action and every pending/rejected proposal is
  // auto_shipped=false. See createAutoShippedAction for the typical
  // caller.
  readonly autoShipped?: boolean;
  // Proposal-boundary permission evaluation. Production proposers pass the
  // exact Signet preflight used by the hypervisor. Keeping this structural
  // avoids coupling persistence to the Signet implementation while allowing
  // the action row and its append-only authority receipt to commit atomically.
  // Legacy/test callers that omit it receive an honest PARTIAL receipt.
  readonly proposalAuthority?: {
    readonly allowed: boolean;
    readonly reason?: string;
    readonly capabilityClassification?: string;
    readonly requiredCapabilities?: readonly string[];
    readonly deferredActionType?: string;
    readonly deferredRequiredCapabilities?: readonly string[];
  };
}

// withTenant already opens BEGIN/COMMIT around its callback (see
// tenant-context.ts), so the action INSERT and the emitEventIn call land
// in the same transaction without us touching transaction boundaries
// here. If emitEventIn throws, withTenant's catch ROLLBACKs both.
export async function createAction(tenantId: TenantId, args: CreateActionArgs): Promise<Action> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO actions (
          tenant_id, proposed_by, action_type, review_class, confidence,
          payload, rationale, disposition,
          customer_id, conversation_id, correlation_id,
          assigned_operator_id, auto_shipped
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        RETURNING ${ACTION_COLUMNS}`,
      [
        tenantId,
        args.proposedBy,
        args.actionType,
        args.reviewClass,
        args.confidence,
        args.payload,
        args.rationale ?? {},
        args.disposition ?? 'pending',
        args.customerId ?? null,
        args.conversationId ?? null,
        args.correlationId ?? null,
        args.assignedOperatorId ?? null,
        args.autoShipped ?? false,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('insert action returned no row');
    const action = rowToAction(row);
    await emitEventIn(client, tenantId, {
      eventType: 'action_proposed',
      actor: `agent:${action.proposedBy}`,
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        review_class: action.reviewClass,
        confidence: action.confidence,
        disposition: action.disposition,
        customer_id: action.customerId,
        conversation_id: action.conversationId,
      },
    });
    const authority = args.proposalAuthority;
    await emitAuthorityReceiptIn(client, {
      tenantId,
      actionId: action.id,
      actionType: action.actionType,
      payload: action.payload,
      boundary: 'proposal',
      decision: authority ? (authority.allowed ? 'ALLOWED' : 'DENIED') : 'PARTIAL',
      source: authority ? 'signet_preflight' : 'proposal_preflight_not_supplied',
      reason: authority?.reason ?? (authority ? null : 'proposal authority evaluation unavailable'),
      correlationId: action.correlationId,
      requiredCapabilities: authority?.requiredCapabilities ?? [],
      deferredRequiredCapabilities: authority?.deferredRequiredCapabilities ?? [],
      ...(authority?.capabilityClassification
        ? { capabilityClassification: authority.capabilityClassification }
        : {}),
      ...(authority?.deferredActionType
        ? { deferredActionType: authority.deferredActionType }
        : {}),
    });
    return action;
  }).then((action) => {
    // Phase 2F: dual-write pending actions into @stack/witness.
    // Fire-and-forget — witness failure must not poison the action
    // lifecycle. Operators can still resolve via the legacy review
    // queue if witness is unavailable.
    //
    // GAP-F-010 cycle break: the mirror is loaded lazily here rather than
    // statically imported. observability/witness/mirror imports Action +
    // decideAction back from this module; a static import in both
    // directions is a runtime cycle. The dual-write is already async and
    // fire-and-forget, so deferring the module load to first-call (post
    // module-init) removes the cycle without changing behavior. This is an
    // init-order break between two legal layers (persistence ⇄
    // observability), NOT a layer-rule evasion.
    if (action.disposition === 'pending') {
      void import('../observability/witness/mirror.js').then((m) =>
        m.mirrorPendingActionToWitness(action),
      );
    }
    return action;
  });
}

// GAP-F-002: create an action the hypervisor decided to AUTO-ship
// (phase-2/3 path, no human review). It lands in disposition 'approved'
// so it flows through the existing outbound shipper, but is stamped
// auto_shipped=true so the ship-time decision gate treats it as
// un-reviewed: it ships only if the re-run hypervisor decision is still
// 'ship'. A phase demotion or re-classification since proposal flips the
// re-run to 'queue' and the gate requeues it rather than shipping.
//
// This is a thin wrapper over createAction so the witness mirror, the
// action_proposed event, and the column set stay in one place.
export async function createAutoShippedAction(
  tenantId: TenantId,
  args: Omit<CreateActionArgs, 'disposition' | 'autoShipped'>,
): Promise<Action> {
  return createAction(tenantId, {
    ...args,
    disposition: 'approved',
    autoShipped: true,
  });
}

// Specific lookup for the HCP booking projection intent. The action payload
// carries bookingId because the action is the governed representation of the
// Reeve booking -> FSM job projection.
export async function findFsmSyncActionByBookingId(
  tenantId: TenantId,
  bookingId: string,
): Promise<Action | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT ${ACTION_COLUMNS}
         FROM actions
        WHERE action_type = 'sync_booking_to_fsm'
          AND payload->>'bookingId' = $1
        ORDER BY created_at ASC
        LIMIT 1`,
      [bookingId],
    );
    const row = result.rows[0];
    return row ? rowToAction(row) : null;
  });
}

export async function getActionById(tenantId: TenantId, id: ActionId): Promise<Action | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT ${ACTION_COLUMNS}
         FROM actions WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? rowToAction(row) : null;
  });
}

export interface ListPendingActionsOptions {
  readonly limit?: number; // default 100
  readonly customerId?: CustomerId; // optional filter
}

export async function listPendingActions(
  tenantId: TenantId,
  options: ListPendingActionsOptions = {},
): Promise<readonly Action[]> {
  const limit = options.limit ?? 100;
  return withTenant(tenantId, async (client) => {
    if (options.customerId !== undefined) {
      const result = await client.query<Row>(
        `SELECT ${ACTION_COLUMNS}
           FROM actions
          WHERE disposition = 'pending'
            AND customer_id = $1
          ORDER BY created_at ASC
          LIMIT $2`,
        [options.customerId, limit],
      );
      return result.rows.map(rowToAction);
    }
    const result = await client.query<Row>(
      `SELECT ${ACTION_COLUMNS}
         FROM actions
        WHERE disposition = 'pending'
        ORDER BY created_at ASC
        LIMIT $1`,
      [limit],
    );
    return result.rows.map(rowToAction);
  });
}

// Role-scoped pending-action listing. Filters in the application layer
// rather than SQL because the action_type → category map lives in the
// domain module (and may grow plugin-supplied categories at v1). With the
// 100-action LIMIT this is trivial; if review queues ever grow past that,
// promote the filter to SQL with a generated category column or a
// CASE-based predicate.
//
// Assignment narrowing (in addition to category):
//   apprentice — sees only actions assigned to them
//   journeyman — sees actions assigned to them OR unassigned (the
//                shared-operations queue)
//   owner / read_only / bookkeeper — assignment is not a filter
export async function listPendingActionsForRole(
  tenantId: TenantId,
  role: OperatorRole,
  viewerOperatorId: OperatorId,
  options: ListPendingActionsOptions = {},
): Promise<readonly Action[]> {
  const all = await listPendingActions(tenantId, options);
  // GAP-7 (per-tenant module scoping): hide actions whose contributing
  // plugin/factory module this tenant has NOT enabled. First-party action
  // types are all-tenant. The enabled-module set is queried ONLY when the
  // batch actually contains a plugin-origin action — with today's
  // all-first-party fleet that never happens, so this filter is byte-identical
  // to before (behavior-preserving). The same predicate + set is used at the
  // item-level view/decide endpoints so an ENABLED tenant sees consistently and
  // a non-enabled tenant is denied on every surface.
  const hasPluginAction = all.some((a) => !isFirstPartyOrigin(actionTypeOrigin(a.actionType)));
  const enabledModules: ReadonlySet<string> = hasPluginAction
    ? new Set(await listEnabledModules(tenantId))
    : NO_ENABLED_MODULES;
  return all.filter((a) => {
    if (!actionTypeAppliesForEnabledSet(a.actionType, enabledModules)) return false;
    if (!canViewActionForRole(role, a.actionType, a.payload)) return false;
    if (role === 'apprentice') return a.assignedOperatorId === viewerOperatorId;
    if (role === 'journeyman') {
      if (actionCategoryFor(a.actionType) !== 'work') return true;
      return a.assignedOperatorId === null || a.assignedOperatorId === viewerOperatorId;
    }
    return true;
  });
}

// Operator decisions on a queued action. Validates the disposition is a
// terminal state and that the action is still 'pending' before transitioning.
export interface DecideActionArgs {
  readonly disposition: 'approved' | 'edited' | 'rejected';
  readonly operatorId: OperatorId;
  readonly payloadFinal?: Readonly<Record<string, unknown>> | null;
}

export async function decideAction(
  tenantId: TenantId,
  id: ActionId,
  args: DecideActionArgs,
): Promise<Action> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `UPDATE actions
          SET disposition = $1,
              operator_id = $2,
              payload_final = $3,
              decided_at = now(),
              -- GAP-F-002: an operator decision is, by definition, a
              -- HUMAN review. Stamp provenance so the ship-time gate
              -- honors the approval (ships unless preflight/policy/
              -- decision REJECT) rather than re-queuing it on a
              -- phase-1 'queue' re-run.
              auto_shipped = false
        WHERE id = $4 AND disposition = 'pending'
        RETURNING ${ACTION_COLUMNS}`,
      [args.disposition, args.operatorId, args.payloadFinal ?? null, id],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(`decideAction: action ${id} not pending or not found in tenant ${tenantId}`);
    }
    const action = rowToAction(row);
    await emitEventIn(client, tenantId, {
      eventType: 'action_decided',
      actor: `operator:${args.operatorId}`,
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        disposition: action.disposition,
        edited: args.payloadFinal != null,
      },
    });
    return action;
  });
}

// Mark an auto-shipped action 'shipped_auto'. Used by the hypervisor in
// Phase 3 routine path; in Phase 1 this should never fire since every
// action queues.
export async function markAutoShipped(tenantId: TenantId, id: ActionId): Promise<Action> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `UPDATE actions
          SET disposition = 'shipped_auto',
              decided_at = now()
        WHERE id = $1 AND disposition = 'pending'
        RETURNING ${ACTION_COLUMNS}`,
      [id],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(`markAutoShipped: action ${id} not pending or not found`);
    }
    const action = rowToAction(row);
    await emitEventIn(client, tenantId, {
      eventType: 'action_shipped_auto',
      actor: 'system',
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        review_class: action.reviewClass,
      },
    });
    return action;
  });
}

// Mark an operator-approved action as successfully shipped to the
// vendor. Disposition stays 'approved' or 'edited' — the operator's
// decision is invariant; this just records the side-effect result.
export async function markActionShipped(
  tenantId: TenantId,
  id: ActionId,
  externalSendId: string,
): Promise<Action> {
  if (failNextMarkActionShipped) {
    const error = failNextMarkActionShipped;
    failNextMarkActionShipped = undefined;
    throw error;
  }
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `UPDATE actions
          SET shipped_at = now(),
              external_send_id = $2
        WHERE id = $1
          AND disposition IN ('approved', 'edited')
          AND shipped_at IS NULL
        RETURNING ${ACTION_COLUMNS}`,
      [id, externalSendId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(`markActionShipped: action ${id} not approved/edited or already shipped`);
    }
    const action = rowToAction(row);
    await emitEventIn(client, tenantId, {
      eventType: 'action_shipped',
      actor: 'system',
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        external_send_id: externalSendId,
      },
    });
    return action;
  });
}

// Mark a shipped action as 'failed' if the underlying side effect (SMS
// send, etc.) errored after the operator approved it. Guarded to the
// states the outbound shipper cycle can produce: approved/edited
// (operator-decided) and shipped_auto (Phase 3 path, present in v0
// solely so the future caller doesn't get a silent failure). Calling
// this on rejected/failed/pending throws — those are terminal or
// pre-decision states and should not be silently overwritten with a
// 'failed' row plus a fresh action_failed event.
export async function markActionFailed(
  tenantId: TenantId,
  id: ActionId,
  reason: string,
): Promise<Action> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `UPDATE actions
          SET disposition = 'failed',
              rationale = COALESCE(rationale, '{}'::jsonb) || $2::jsonb,
              decided_at = COALESCE(decided_at, now())
        WHERE id = $1
          AND disposition IN ('approved', 'edited', 'shipped_auto')
        RETURNING ${ACTION_COLUMNS}`,
      [id, JSON.stringify({ failure_reason: reason, failed_at: new Date().toISOString() })],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(
        `markActionFailed: action ${id} not in a failable state (must be approved/edited/shipped_auto)`,
      );
    }
    const action = rowToAction(row);
    await emitEventIn(client, tenantId, {
      eventType: 'action_failed',
      actor: 'system',
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        reason,
      },
    });
    return action;
  });
}

// Mark an operator-approved action as ambiguous after an external
// dispatch may have happened. Unlike 'failed', this is a hard stop: the
// shipper must not automatically retry because a duplicate customer-facing
// side effect may already exist upstream.
export async function markActionUnknownOutcome(
  tenantId: TenantId,
  id: ActionId,
  reason: string,
): Promise<Action> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `UPDATE actions
          SET disposition = 'unknown_outcome',
              rationale = COALESCE(rationale, '{}'::jsonb) || $2::jsonb,
              decided_at = COALESCE(decided_at, now())
        WHERE id = $1
          AND disposition IN ('approved', 'edited', 'shipped_auto')
        RETURNING ${ACTION_COLUMNS}`,
      [
        id,
        JSON.stringify({
          unknown_outcome_reason: reason,
          unknown_outcome_at: new Date().toISOString(),
        }),
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(
        `markActionUnknownOutcome: action ${id} not in an unknown-outcome state (must be approved/edited/shipped_auto)`,
      );
    }
    const action = rowToAction(row);
    await emitEventIn(client, tenantId, {
      eventType: 'action_unknown_outcome',
      actor: 'system',
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        reason,
      },
    });
    return action;
  });
}

// GAP-F-002: send an AUTO-shipped action back to human review. Called by
// the ship-time decision gate when an un-reviewed (auto_shipped=true)
// action's re-run decision is no longer 'ship' (phase demotion or
// re-classification to sensitive/restricted since the auto-decision).
// This is NOT a failure: the action returns to disposition='pending'
// with auto_shipped cleared and its ship lease released, so it re-appears
// in the operator review queue. Guarded to (disposition='approved' AND
// auto_shipped=true) — a genuine human-approved action ('edited', or
// approved with auto_shipped=false) is never silently demoted to pending.
export async function requeueAutoShippedAction(
  tenantId: TenantId,
  id: ActionId,
  reason: string,
): Promise<Action> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `UPDATE actions
          SET disposition = 'pending',
              auto_shipped = false,
              operator_id = NULL,
              decided_at = NULL,
              ship_lease_until = NULL,
              rationale = COALESCE(rationale, '{}'::jsonb) || $2::jsonb
        WHERE id = $1
          AND disposition = 'approved'
          AND auto_shipped = true
          AND shipped_at IS NULL
        RETURNING ${ACTION_COLUMNS}`,
      [
        id,
        JSON.stringify({
          ship_time_requeue_reason: reason,
          requeued_at: new Date().toISOString(),
        }),
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(
        `requeueAutoShippedAction: action ${id} not an un-shipped auto-shipped approved action`,
      );
    }
    const action = rowToAction(row);
    await emitEventIn(client, tenantId, {
      eventType: 'action_requeued',
      actor: 'hypervisor:ship_time_gate',
      correlationId: action.correlationId,
      payload: {
        action_id: action.id,
        action_type: action.actionType,
        reason,
      },
    });
    return action;
  });
}

// Shorten an already-claimed ship lease after a pre-dispatch deferral.
// The action remains approved/edited and unshipped, but the next shipper
// tick should not wait for the full crash-recovery lease window before
// re-checking a transient dependency/system/policy condition.
//
// This is intentionally not an event: the lease is an internal scheduler
// coordination detail, not an operator decision or external side effect.
export async function backoffShippableAction(
  tenantId: TenantId,
  id: ActionId,
  delayMs: number,
): Promise<void> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ readonly id: string }>(
      `UPDATE actions
          SET ship_lease_until = now() + ($2::int || ' milliseconds')::interval
        WHERE id = $1
          AND disposition IN ('approved', 'edited')
          AND shipped_at IS NULL
        RETURNING id`,
      [id, delayMs],
    );
    if (!result.rows[0]) {
      throw new Error(
        `backoffShippableAction: action ${id} not approved/edited or already shipped`,
      );
    }
  });
}

// Default ship lease window. Long enough that a single shipper pass
// (capability + policy gate + one vendor call) finishes well inside it,
// short enough that a crashed pass's actions are re-leased on the next
// tick rather than stranded. The operation_manifest (GAP-F-006) is the
// durable guard against a duplicate VENDOR call; this lease only stops
// two overlapping ticks from doing redundant work on the same row.
const SHIP_LEASE_MS = 5 * 60_000;

// Privileged cross-tenant lister + leaser. Returns actions that have
// been approved or edited by the operator but not yet shipped to the
// vendor, AND atomically stamps a ship lease on the rows it returns so a
// concurrent shipper tick does not grab the same actions (GAP-F-007c).
//
// The claim runs in one transaction:
//   1. SELECT candidate rows FOR UPDATE SKIP LOCKED — a row another tick
//      is currently leasing inside its own transaction is skipped rather
//      than blocked on.
//   2. Filter out rows whose ship_lease_until is still in the future
//      (a prior tick leased them and is presumably still working).
//   3. UPDATE the surviving rows' ship_lease_until = now() + window in
//      the SAME transaction, so the lease is visible to the next tick the
//      moment this one commits.
// Bypasses RLS the same way the gmail polling cycle does its tenant
// enumeration. Application code outside the jobs layer should never
// call this.
export async function listShippableActions(limit = 200): Promise<readonly Action[]> {
  const pool = getAuthPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const candidates = await client.query<{ id: string }>(
      `SELECT id
         FROM actions
        WHERE disposition IN ('approved', 'edited')
          AND shipped_at IS NULL
          AND (ship_lease_until IS NULL OR ship_lease_until < now())
        ORDER BY created_at ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [limit],
    );
    const ids = candidates.rows.map((r) => r.id);
    if (ids.length === 0) {
      await client.query('COMMIT');
      return [];
    }
    const leased = await client.query<Row>(
      `UPDATE actions
          SET ship_lease_until = now() + ($2::int || ' milliseconds')::interval
        WHERE id = ANY($1::uuid[])
        RETURNING ${ACTION_COLUMNS}`,
      [ids, SHIP_LEASE_MS],
    );
    await client.query('COMMIT');
    return leased.rows.map(rowToAction);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
