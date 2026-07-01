// Tenant-context wrapper. Every business-table query goes through one of
// these helpers. The session-local `app.current_tenant_id` setting is
// read by the database's row-level-security policies (defined in the
// tenant_context_function migration).
//
// `withTenant` is the normal path: every application query against
// business tables uses it.
//
// `withSystem` is the rare exception for system operations (migrations,
// the authentication-lookup-by-email flow that has not yet derived a
// tenant). System mode does NOT set tenant context, so RLS-protected
// queries will fail unless they go through a SECURITY DEFINER function
// or operate on tables explicitly outside the RLS regime.

import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import type { TenantId } from '../domain/types.js';
import { resolveControlPlanePool, resolveTenantPool } from './shard-resolver.js';

export type TenantQuery<T> = (client: PoolClient) => Promise<T>;

// GAP-F-016: sink for the tamper-evident tenant-isolation receipt. The
// emit needs appendEvent (events.ts), but events.ts imports withTenant from
// THIS module — a direct dependency the other way would be a cycle. So
// events.ts REGISTERS its emitter here at module load via
// setTenantIsolationSink; until then the default is a no-op (the receipt is
// best-effort and must never mask the original DB rejection). One-way edge
// (events → tenant-context), no cycle.
export type TenantIsolationSink = (args: {
  tenantId: TenantId;
  err: unknown;
  operation: string;
}) => Promise<void>;

let isolationSink: TenantIsolationSink | null = null;

export function setTenantIsolationSink(sink: TenantIsolationSink | null): void {
  isolationSink = sink;
}

export async function withTenant<T>(tenantId: TenantId, fn: TenantQuery<T>): Promise<T> {
  const pool = await resolveTenantPool(tenantId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // SET LOCAL via set_config is bounded to the transaction. Parameterized
    // to defense-in-depth even though tenantId is application-supplied UUID.
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    // GAP-F-016: a DB-level tenant-isolation rejection (RLS 42501 /
    // fail-closed tenant guard P0001 / WITH CHECK 23514) is recorded as a
    // tamper-evident security receipt on a fresh connection so the
    // attempt is auditable even though the write was refused. The receipt
    // is best-effort and never masks the original error. Guard against
    // recursion: a receipt-emit that itself hits the guard is swallowed
    // inside recordTenantIsolationViolation.
    //
    // Route the rejection to the registered isolation sink (events.ts wires
    // it). The sink owns SQLSTATE detection + the best-effort append; it
    // must never throw (a receipt-emit failure cannot mask the original DB
    // rejection, which is re-thrown below). No-op until registered.
    if (isolationSink) {
      await isolationSink({ tenantId, err, operation: 'withTenant' }).catch(() => undefined);
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function withSystem<T>(fn: TenantQuery<T>): Promise<T> {
  const pool = resolveControlPlanePool();
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

// Convenience for one-shot queries scoped to a tenant.
export async function tenantQuery<R extends QueryResultRow = QueryResultRow>(
  tenantId: TenantId,
  text: string,
  values?: readonly unknown[],
): Promise<QueryResult<R>> {
  return withTenant(tenantId, async (client) =>
    client.query<R>(text, values as unknown[] | undefined),
  );
}
