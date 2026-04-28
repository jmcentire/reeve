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
import { getPool } from './pool.js';

export type TenantQuery<T> = (client: PoolClient) => Promise<T>;

export async function withTenant<T>(tenantId: TenantId, fn: TenantQuery<T>): Promise<T> {
  const pool = getPool();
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
    throw err;
  } finally {
    client.release();
  }
}

export async function withSystem<T>(fn: TenantQuery<T>): Promise<T> {
  const pool = getPool();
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
