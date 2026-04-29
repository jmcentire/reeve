// Action persistence — the queued + dispositioned representation of
// every agent proposal. Reads and writes are scoped per tenant via RLS.
// The hypervisor decides ship/queue/reject; this module records the
// decision and tracks the operator's eventual disposition.

import type { CustomerId, OperatorId, TenantId } from '../domain/types.js';
import type { ReviewClass } from '../hypervisor/index.js';
import { getAuthPool } from './auth-pool.js';
import type { ConversationId } from './conversations.js';
import { emitEventIn } from './events.js';
import { withTenant } from './tenant-context.js';

declare const actionBrand: unique symbol;
export type ActionId = string & { readonly [actionBrand]: 'ActionId' };
export const actionId = (s: string): ActionId => s as ActionId;

export type ActionDisposition =
  | 'pending'
  | 'approved'
  | 'edited'
  | 'rejected'
  | 'shipped_auto'
  | 'failed';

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
  readonly shippedAt: Date | null;
  readonly externalSendId: string | null;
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
  readonly shipped_at: Date | null;
  readonly external_send_id: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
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
    shippedAt: row.shipped_at,
    externalSendId: row.external_send_id,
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
          customer_id, conversation_id, correlation_id
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        RETURNING id, tenant_id, proposed_by, action_type, review_class, confidence,
                  payload, rationale, disposition, payload_final,
                  operator_id, decided_at, customer_id, conversation_id, correlation_id,
                  shipped_at, external_send_id, created_at, updated_at`,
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
    return action;
  });
}

export async function getActionById(tenantId: TenantId, id: ActionId): Promise<Action | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT id, tenant_id, proposed_by, action_type, review_class, confidence,
              payload, rationale, disposition, payload_final,
              operator_id, decided_at, customer_id, conversation_id, correlation_id,
              shipped_at, external_send_id, created_at, updated_at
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
        `SELECT id, tenant_id, proposed_by, action_type, review_class, confidence,
                payload, rationale, disposition, payload_final,
                operator_id, decided_at, customer_id, conversation_id, correlation_id,
                shipped_at, external_send_id, created_at, updated_at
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
      `SELECT id, tenant_id, proposed_by, action_type, review_class, confidence,
              payload, rationale, disposition, payload_final,
              operator_id, decided_at, customer_id, conversation_id, correlation_id,
              shipped_at, external_send_id, created_at, updated_at
         FROM actions
        WHERE disposition = 'pending'
        ORDER BY created_at ASC
        LIMIT $1`,
      [limit],
    );
    return result.rows.map(rowToAction);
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
              decided_at = now()
        WHERE id = $4 AND disposition = 'pending'
        RETURNING id, tenant_id, proposed_by, action_type, review_class, confidence,
                  payload, rationale, disposition, payload_final,
                  operator_id, decided_at, customer_id, conversation_id, correlation_id,
                  shipped_at, external_send_id, created_at, updated_at`,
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
        RETURNING id, tenant_id, proposed_by, action_type, review_class, confidence,
                  payload, rationale, disposition, payload_final,
                  operator_id, decided_at, customer_id, conversation_id, correlation_id,
                  shipped_at, external_send_id, created_at, updated_at`,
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
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `UPDATE actions
          SET shipped_at = now(),
              external_send_id = $2
        WHERE id = $1
          AND disposition IN ('approved', 'edited')
          AND shipped_at IS NULL
        RETURNING id, tenant_id, proposed_by, action_type, review_class, confidence,
                  payload, rationale, disposition, payload_final,
                  operator_id, decided_at, customer_id, conversation_id, correlation_id,
                  shipped_at, external_send_id, created_at, updated_at`,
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
        RETURNING id, tenant_id, proposed_by, action_type, review_class, confidence,
                  payload, rationale, disposition, payload_final,
                  operator_id, decided_at, customer_id, conversation_id, correlation_id,
                  shipped_at, external_send_id, created_at, updated_at`,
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

// Privileged cross-tenant lister. Returns actions that have been
// approved or edited by the operator but not yet shipped to the vendor.
// Used by the outbound shipper cycle; bypasses RLS the same way the
// gmail polling cycle does its tenant enumeration. Application code
// outside the jobs layer should never call this.
export async function listShippableActions(limit = 200): Promise<readonly Action[]> {
  const result = await getAuthPool().query<Row>(
    `SELECT id, tenant_id, proposed_by, action_type, review_class, confidence,
            payload, rationale, disposition, payload_final,
            operator_id, decided_at, customer_id, conversation_id, correlation_id,
            shipped_at, external_send_id, created_at, updated_at
       FROM actions
      WHERE disposition IN ('approved', 'edited')
        AND shipped_at IS NULL
      ORDER BY created_at ASC
      LIMIT $1`,
    [limit],
  );
  return result.rows.map(rowToAction);
}
