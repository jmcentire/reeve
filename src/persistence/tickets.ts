// Ticket persistence. Operator-managed work items that are not
// actions. Migration: db/migrations/20260504000000_operator_tickets.sql.
//
// Same shape as the existing actions/customers persistence: every
// query runs inside `withTenant` so RLS isolates tenants; every
// state-mutating function emits an event into the append-only log.
//
// Ticket lifecycle:
//   open → in_progress → done
//          ↘ cancelled
//   Any transition is allowed; the operator UI surfaces the natural
//   forward path. Apprentice can train on operator transition
//   patterns the same way it trains on action dispositions.

import type { CustomerId, OperatorId, TenantId } from '../domain/types.js';
import type { ActionId } from './actions.js';
import { emitEventIn } from './events.js';
import { withTenant } from './tenant-context.js';

export type TicketId = string & { readonly __brand: 'TicketId' };
export const ticketId = (s: string): TicketId => s as TicketId;

export type TicketStatus = 'open' | 'in_progress' | 'done' | 'cancelled';
export type TicketPriority = 'low' | 'medium' | 'high' | 'urgent';

export interface Ticket {
  readonly id: TicketId;
  readonly tenantId: TenantId;
  readonly customerId: CustomerId | null;
  readonly actionId: ActionId | null;
  readonly parentTicketId: TicketId | null;
  readonly title: string;
  readonly description: string | null;
  readonly status: TicketStatus;
  readonly priority: TicketPriority;
  readonly dueDate: Date | null;
  readonly ownerId: OperatorId | null;
  readonly createdByOperatorId: OperatorId | null;
  readonly proposedByActionId: ActionId | null;
  readonly completedAt: Date | null;
  readonly cancelledAt: Date | null;
  readonly cancellationReason: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface TicketRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly customer_id: string | null;
  readonly action_id: string | null;
  readonly parent_ticket_id: string | null;
  readonly title: string;
  readonly description: string | null;
  readonly status: string;
  readonly priority: string;
  readonly due_date: Date | null;
  readonly owner_id: string | null;
  readonly created_by_operator_id: string | null;
  readonly proposed_by_action_id: string | null;
  readonly completed_at: Date | null;
  readonly cancelled_at: Date | null;
  readonly cancellation_reason: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

function rowToTicket(r: TicketRow): Ticket {
  return {
    id: ticketId(r.id),
    tenantId: r.tenant_id as TenantId,
    customerId: r.customer_id as CustomerId | null,
    actionId: r.action_id as ActionId | null,
    parentTicketId: r.parent_ticket_id ? ticketId(r.parent_ticket_id) : null,
    title: r.title,
    description: r.description,
    status: r.status as TicketStatus,
    priority: r.priority as TicketPriority,
    dueDate: r.due_date,
    ownerId: r.owner_id as OperatorId | null,
    createdByOperatorId: r.created_by_operator_id as OperatorId | null,
    proposedByActionId: r.proposed_by_action_id as ActionId | null,
    completedAt: r.completed_at,
    cancelledAt: r.cancelled_at,
    cancellationReason: r.cancellation_reason,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const SELECT_COLUMNS = `id, tenant_id, customer_id, action_id, parent_ticket_id,
  title, description, status, priority, due_date, owner_id,
  created_by_operator_id, proposed_by_action_id,
  completed_at, cancelled_at, cancellation_reason,
  created_at, updated_at`;

export interface CreateTicketArgs {
  readonly title: string;
  readonly description?: string;
  readonly priority?: TicketPriority;
  readonly dueDate?: Date | null;
  readonly customerId?: CustomerId;
  readonly actionId?: ActionId;
  readonly parentTicketId?: TicketId;
  readonly ownerId?: OperatorId;
  readonly createdByOperatorId?: OperatorId;
  readonly proposedByActionId?: ActionId;
}

export async function createTicket(tenantId: TenantId, args: CreateTicketArgs): Promise<Ticket> {
  return withTenant(tenantId, async (client) => {
    return createTicketIn(client, tenantId, args);
  });
}

export async function getTicketById(tenantId: TenantId, id: TicketId): Promise<Ticket | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<TicketRow>(
      `SELECT ${SELECT_COLUMNS} FROM tickets WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? rowToTicket(row) : null;
  });
}

export async function findOpenTicketByActionId(
  tenantId: TenantId,
  actionId: ActionId,
): Promise<Ticket | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<TicketRow>(
      `SELECT ${SELECT_COLUMNS}
         FROM tickets
        WHERE action_id = $1
          AND status IN ('open', 'in_progress')
        ORDER BY created_at DESC
        LIMIT 1`,
      [actionId],
    );
    const row = result.rows[0];
    return row ? rowToTicket(row) : null;
  });
}

export async function ensureOpenTicketByActionId(
  tenantId: TenantId,
  actionId: ActionId,
  args: CreateTicketArgs,
): Promise<{ readonly ticket: Ticket; readonly created: boolean }> {
  return withTenant(tenantId, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `tickets.action:${tenantId}:${actionId}`,
    ]);
    const existing = await findOpenTicketByActionIdIn(client, actionId);
    if (existing) return { ticket: existing, created: false };
    const ticket = await createTicketIn(client, tenantId, { ...args, actionId });
    return { ticket, created: true };
  });
}

async function createTicketIn(
  client: import('pg').PoolClient,
  tenantId: TenantId,
  args: CreateTicketArgs,
): Promise<Ticket> {
  const result = await client.query<TicketRow>(
    `INSERT INTO tickets (
        tenant_id, customer_id, action_id, parent_ticket_id,
        title, description, priority, due_date, owner_id,
        created_by_operator_id, proposed_by_action_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING ${SELECT_COLUMNS}`,
    [
      tenantId,
      args.customerId ?? null,
      args.actionId ?? null,
      args.parentTicketId ?? null,
      args.title,
      args.description ?? null,
      args.priority ?? 'medium',
      args.dueDate ?? null,
      args.ownerId ?? null,
      args.createdByOperatorId ?? null,
      args.proposedByActionId ?? null,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('createTicket: insert returned no row');
  const ticket = rowToTicket(row);
  // Atomic audit: emit on the SAME client/transaction as the INSERT so the
  // ticket row and its ticket_created event commit (or roll back) together —
  // a separate appendEvent would open its own transaction and could diverge
  // from the mutation on a crash between them.
  await emitEventIn(client, tenantId, {
    eventType: 'ticket_created',
    actor: args.createdByOperatorId ?? 'system',
    payload: {
      ticketId: ticket.id,
      title: ticket.title,
      priority: ticket.priority,
      ownerId: ticket.ownerId,
      customerId: ticket.customerId,
    },
  });
  return ticket;
}

async function findOpenTicketByActionIdIn(
  client: import('pg').PoolClient,
  actionId: ActionId,
): Promise<Ticket | null> {
  const result = await client.query<TicketRow>(
    `SELECT ${SELECT_COLUMNS}
       FROM tickets
      WHERE action_id = $1
        AND status IN ('open', 'in_progress')
      ORDER BY created_at DESC
      LIMIT 1`,
    [actionId],
  );
  const row = result.rows[0];
  return row ? rowToTicket(row) : null;
}

export interface ListTicketsOptions {
  readonly status?: TicketStatus | readonly TicketStatus[];
  readonly ownerId?: OperatorId;
  readonly customerId?: CustomerId;
  readonly limit?: number;
}

export async function listTickets(
  tenantId: TenantId,
  options: ListTicketsOptions = {},
): Promise<readonly Ticket[]> {
  return withTenant(tenantId, async (client) => {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (options.status) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      params.push(statuses);
      conditions.push(`status = ANY($${params.length}::text[])`);
    }
    if (options.ownerId) {
      params.push(options.ownerId);
      conditions.push(`owner_id = $${params.length}`);
    }
    if (options.customerId) {
      params.push(options.customerId);
      conditions.push(`customer_id = $${params.length}`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(options.limit ?? 100);

    const result = await client.query<TicketRow>(
      `SELECT ${SELECT_COLUMNS} FROM tickets
        ${where}
        ORDER BY
          CASE priority
            WHEN 'urgent' THEN 0
            WHEN 'high' THEN 1
            WHEN 'medium' THEN 2
            WHEN 'low' THEN 3
          END,
          due_date NULLS LAST,
          created_at DESC
        LIMIT $${params.length}`,
      params,
    );
    return result.rows.map(rowToTicket);
  });
}

export interface UpdateTicketStatusArgs {
  readonly status: TicketStatus;
  readonly operatorId: OperatorId;
  readonly cancellationReason?: string;
}

export async function updateTicketStatus(
  tenantId: TenantId,
  id: TicketId,
  args: UpdateTicketStatusArgs,
): Promise<Ticket> {
  return withTenant(tenantId, async (client) => {
    const completedAt = args.status === 'done' ? new Date() : null;
    const cancelledAt = args.status === 'cancelled' ? new Date() : null;
    const result = await client.query<TicketRow>(
      `UPDATE tickets
          SET status = $1,
              completed_at = $2,
              cancelled_at = $3,
              cancellation_reason = $4,
              updated_at = now()
        WHERE id = $5
        RETURNING ${SELECT_COLUMNS}`,
      [args.status, completedAt, cancelledAt, args.cancellationReason ?? null, id],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`updateTicketStatus: ticket ${id} not found in tenant ${tenantId}`);
    const ticket = rowToTicket(row);
    const eventType =
      args.status === 'done'
        ? 'ticket_completed'
        : args.status === 'cancelled'
          ? 'ticket_cancelled'
          : 'ticket_assigned';
    // Atomic audit: emit on the mutation's client so the status change and its
    // event share one transaction (no orphan ticket-change without an audit,
    // no orphan audit without the change).
    await emitEventIn(client, tenantId, {
      eventType,
      actor: args.operatorId,
      payload: {
        ticketId: ticket.id,
        status: ticket.status,
        operatorId: args.operatorId,
        ...(args.cancellationReason ? { reason: args.cancellationReason } : {}),
      },
    });
    return ticket;
  });
}

export async function assignTicket(
  tenantId: TenantId,
  id: TicketId,
  ownerId: OperatorId,
): Promise<Ticket> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<TicketRow>(
      `UPDATE tickets SET owner_id = $1, updated_at = now() WHERE id = $2 RETURNING ${SELECT_COLUMNS}`,
      [ownerId, id],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`assignTicket: ticket ${id} not found in tenant ${tenantId}`);
    const ticket = rowToTicket(row);
    // Atomic audit: emit on the mutation's client so the owner change and its
    // event commit together in one transaction.
    await emitEventIn(client, tenantId, {
      eventType: 'ticket_assigned',
      actor: ownerId,
      payload: { ticketId: ticket.id, ownerId },
    });
    return ticket;
  });
}
