// Append-only event log. Application-level entry point for emitting events;
// database triggers (Sprint 5+) will also write here automatically.
// Immutability is enforced by triggers in the migration; verified by
// tests/integration/persistence/event-immutability.test.ts.
//
// As of #90, every emit also extends a per-tenant Tessera-equivalent
// hash chain (`prev_hash`, `this_hash` columns). Inserts within a
// single tenant serialize via `pg_advisory_xact_lock` so the chain
// stays linear under concurrent writes. See `event-chain.ts`.
//
// Two emit paths:
//   - appendEvent: standalone — opens its own withTenant connection.
//     Use when the event isn't naturally part of a larger transaction.
//   - emitEventIn: transaction-scoped — takes an existing pg client so
//     the event INSERT lives in the same transaction as a mutation.
//     Use whenever the audit row needs to be atomic with the state change
//     it records.

import { randomUUID } from 'node:crypto';
import type { TenantId } from '../domain/types.js';
import {
  type ChainableEvent,
  computeEventHash,
  getChainHead,
  lockTenantChain,
} from './event-chain.js';
import {
  buildTenantIsolationReceipt,
  isTenantIsolationError,
  markEmittingReceipt,
} from './security-receipts.js';
import { setTenantIsolationSink, withTenant } from './tenant-context.js';

export interface DomainEvent {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly eventType: string;
  readonly actor: string;
  readonly correlationId: string | null;
  readonly payload: Record<string, unknown>;
  readonly occurredAt: Date;
  readonly prevHash: string | null;
  readonly thisHash: string;
}

interface EventRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly event_type: string;
  readonly actor: string;
  readonly correlation_id: string | null;
  readonly payload: Record<string, unknown>;
  readonly occurred_at: Date;
  readonly prev_hash: string | null;
  readonly this_hash: string;
}

export interface EmitEventArgs {
  readonly eventType: string;
  readonly actor: string;
  readonly correlationId?: string | null;
  readonly payload?: Record<string, unknown>;
}

// Type alias for the pg client a withTenant block hands its callback.
type PgClient = Parameters<Parameters<typeof withTenant>[1]>[0];

// Allocate the id + occurred_at + chain-link fields client-side so the
// hash can be computed before the INSERT runs. This is safe because:
//   (1) UUID v4 collision probability is negligible
//   (2) occurred_at is the *application* clock; for event-stream
//       semantics we want the time the application chose to emit, not
//       whenever Postgres got around to it
//   (3) the INSERT still validates uniqueness on id via the PK
async function buildChainedRow(
  client: PgClient,
  tenantId: TenantId,
  args: EmitEventArgs,
): Promise<{
  readonly id: string;
  readonly occurredAt: Date;
  readonly prevHash: string | null;
  readonly thisHash: string;
}> {
  await lockTenantChain(client, tenantId);
  const prevHash = await getChainHead(client, tenantId);
  const id = randomUUID();
  const occurredAt = new Date();
  const event: ChainableEvent = {
    id,
    tenantId,
    eventType: args.eventType,
    actor: args.actor,
    correlationId: args.correlationId ?? null,
    payload: args.payload ?? {},
    occurredAt,
    prevHash,
  };
  const thisHash = computeEventHash(event);
  return { id, occurredAt, prevHash, thisHash };
}

function rowToDomainEvent(row: EventRow): DomainEvent {
  return {
    id: row.id,
    tenantId: row.tenant_id as TenantId,
    eventType: row.event_type,
    actor: row.actor,
    correlationId: row.correlation_id,
    payload: row.payload,
    occurredAt: row.occurred_at,
    prevHash: row.prev_hash,
    thisHash: row.this_hash,
  };
}

// GAP-F-016: wire the tamper-evident tenant-isolation receipt at module
// load. withTenant calls this sink on a DB-level RLS/policy rejection; the
// sink detects the SQLSTATE (security-receipts, pure) and appends the
// receipt on a FRESH connection (the failed txn is already rolled back).
// The re-entrancy guard prevents an infinite loop if the append itself
// hits the tenant guard. Best-effort: any failure here is swallowed so the
// original rejection still propagates.
setTenantIsolationSink(async ({ tenantId, err, operation }) => {
  if (!isTenantIsolationError(err)) return;
  const receipt = buildTenantIsolationReceipt({
    tenantId,
    actor: 'system:tenant_guard',
    err,
    operation,
  });
  markEmittingReceipt(true);
  try {
    await appendEvent(tenantId, {
      eventType: receipt.eventType,
      actor: receipt.actor,
      payload: receipt.payload,
    });
  } catch {
    // Best-effort — never mask the original rejection.
  } finally {
    markEmittingReceipt(false);
  }
});

export async function appendEvent(tenantId: TenantId, args: EmitEventArgs): Promise<DomainEvent> {
  return withTenant(tenantId, async (client) => {
    const link = await buildChainedRow(client, tenantId, args);
    const result = await client.query<EventRow>(
      `INSERT INTO events
            (id, tenant_id, event_type, actor, correlation_id, payload,
             occurred_at, prev_hash, this_hash)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
       RETURNING id, tenant_id, event_type, actor, correlation_id,
                 payload, occurred_at, prev_hash, this_hash`,
      [
        link.id,
        tenantId,
        args.eventType,
        args.actor,
        args.correlationId ?? null,
        JSON.stringify(args.payload ?? {}),
        link.occurredAt,
        link.prevHash,
        link.thisHash,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('insert event returned no row');
    return rowToDomainEvent(row);
  });
}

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
  const link = await buildChainedRow(client, tenantId, args);
  const result = await client.query<EventRow>(
    `INSERT INTO events
          (id, tenant_id, event_type, actor, correlation_id, payload,
           occurred_at, prev_hash, this_hash)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
     RETURNING id, tenant_id, event_type, actor, correlation_id,
               payload, occurred_at, prev_hash, this_hash`,
    [
      link.id,
      tenantId,
      args.eventType,
      args.actor,
      args.correlationId ?? null,
      JSON.stringify(args.payload ?? {}),
      link.occurredAt,
      link.prevHash,
      link.thisHash,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('insert event returned no row');
  return rowToDomainEvent(row);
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
      `SELECT id, tenant_id, event_type, actor, correlation_id, payload,
              occurred_at, prev_hash, this_hash
         FROM events
         ${where}
        ORDER BY chain_seq DESC
        LIMIT $${params.length}`,
      params,
    );
    return result.rows.map(rowToDomainEvent);
  });
}
