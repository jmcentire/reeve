// Append-only event log. Application-level entry point for emitting events;
// database triggers (Sprint 5+) will also write here automatically.
// Immutability is enforced by triggers in the migration; verified by
// tests/integration/persistence/event-immutability.test.ts.
//
// Two emit paths:
//   - appendEvent: standalone — opens its own withTenant connection.
//     Use when the event isn't naturally part of a larger transaction.
//   - emitEventIn: transaction-scoped — takes an existing pg client so
//     the event INSERT lives in the same transaction as a mutation.
//     Use whenever the audit row needs to be atomic with the state change
//     it records.

import type { TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

export interface DomainEvent {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly eventType: string;
  readonly actor: string;
  readonly correlationId: string | null;
  readonly payload: Record<string, unknown>;
  readonly occurredAt: Date;
}

interface EventRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly event_type: string;
  readonly actor: string;
  readonly correlation_id: string | null;
  readonly payload: Record<string, unknown>;
  readonly occurred_at: Date;
}

export interface EmitEventArgs {
  readonly eventType: string;
  readonly actor: string;
  readonly correlationId?: string | null;
  readonly payload?: Record<string, unknown>;
}

export async function appendEvent(tenantId: TenantId, args: EmitEventArgs): Promise<DomainEvent> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<EventRow>(
      `INSERT INTO events (tenant_id, event_type, actor, correlation_id, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING id, tenant_id, event_type, actor, correlation_id, payload, occurred_at`,
      [
        tenantId,
        args.eventType,
        args.actor,
        args.correlationId ?? null,
        JSON.stringify(args.payload ?? {}),
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('insert event returned no row');
    return {
      id: row.id,
      tenantId: row.tenant_id as TenantId,
      eventType: row.event_type,
      actor: row.actor,
      correlationId: row.correlation_id,
      payload: row.payload,
      occurredAt: row.occurred_at,
    };
  });
}

// Type alias for the pg client a withTenant block hands its callback.
type PgClient = Parameters<Parameters<typeof withTenant>[1]>[0];

// Transaction-scoped event emit. Uses an existing client (already in a
// tenant context via withTenant) so the audit row is INSERT'd inside
// the same transaction as the mutation it records. Reads the tenant
// from the session via app_current_tenant_id() — no need to thread it
// in explicitly.
export async function emitEventIn(
  client: PgClient,
  tenantId: TenantId,
  args: EmitEventArgs,
): Promise<DomainEvent> {
  const result = await client.query<EventRow>(
    `INSERT INTO events (tenant_id, event_type, actor, correlation_id, payload)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     RETURNING id, tenant_id, event_type, actor, correlation_id, payload, occurred_at`,
    [
      tenantId,
      args.eventType,
      args.actor,
      args.correlationId ?? null,
      JSON.stringify(args.payload ?? {}),
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('insert event returned no row');
  return {
    id: row.id,
    tenantId: row.tenant_id as TenantId,
    eventType: row.event_type,
    actor: row.actor,
    correlationId: row.correlation_id,
    payload: row.payload,
    occurredAt: row.occurred_at,
  };
}

export interface ListEventsOptions {
  // Filter by exact event_type. Omitted = all types.
  readonly eventType?: string;
  // Filter by actor prefix (e.g. 'plugin:reeve.tcpa').
  readonly actorPrefix?: string;
  readonly limit?: number; // default 200
}

// Tenant-scoped event read. RLS limits to the current tenant's
// rows; the optional eventType/actorPrefix filters narrow further.
// Used by the per-plugin audit dashboard and tests verifying audit
// emission.
export async function listEvents(
  tenantId: TenantId,
  options: ListEventsOptions = {},
): Promise<readonly DomainEvent[]> {
  const limit = options.limit ?? 200;
  return withTenant(tenantId, async (client) => {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (options.eventType !== undefined) {
      params.push(options.eventType);
      conditions.push(`event_type = $${params.length}`);
    }
    if (options.actorPrefix !== undefined) {
      params.push(`${options.actorPrefix}%`);
      conditions.push(`actor LIKE $${params.length}`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);
    const result = await client.query<EventRow>(
      `SELECT id, tenant_id, event_type, actor, correlation_id, payload, occurred_at
         FROM events
         ${where}
        ORDER BY occurred_at DESC
        LIMIT $${params.length}`,
      params,
    );
    return result.rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id as TenantId,
      eventType: row.event_type,
      actor: row.actor,
      correlationId: row.correlation_id,
      payload: row.payload,
      occurredAt: row.occurred_at,
    }));
  });
}
