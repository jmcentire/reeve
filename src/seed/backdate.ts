// Post-insert backdating for server-`now()`-stamped rows (plan 04, Phase 1).
//
// Message rows can be BORN backdated (ingestInboundSms / insertInboundEmail
// thread a caller-supplied `receivedAt`), but customer/action rows are stamped
// `created_at = now()` by their production insert. To give the corpus temporal
// variety those rows must be backdated AFTER insert, via the same
// wall-clock-relative idiom the analyst projections read
// (analyst-projections.ts / src/seed/time.ts:relativeInterval).
//
// HARD LIMITS:
//   * Only MUTABLE business tables are backdatable. `events` is append-only
//     (CLAUDE.md; the app role has UPDATE/DELETE REVOKEd) and must NEVER be
//     backdated — the table allow-list below enforces this: `backdateCreatedAt`
//     throws on anything not explicitly listed.
//   * Runs through the TenantTarget seam (never getPool()) with tenant context
//     set, so it stays shard-agnostic and RLS-scoped.

import { relativeInterval } from './time.js';
import type { TenantTarget } from './types.js';

// The only tables the seeder may backdate. `events` is deliberately absent.
const BACKDATABLE_TABLES: ReadonlySet<string> = new Set(['customers', 'actions']);

export class BackdateNotAllowedError extends Error {
  constructor(readonly table: string) {
    super(
      `backdateCreatedAt: refusing to backdate '${table}' — allowed tables are ` +
        `${[...BACKDATABLE_TABLES].join(', ')}; events is append-only and must never be backdated.`,
    );
    this.name = 'BackdateNotAllowedError';
  }
}

// Set `created_at = now() - <daysAgo> days` for the given ids, under the
// tenant's target. No-op on an empty id list.
export async function backdateCreatedAt(
  target: TenantTarget,
  table: string,
  ids: readonly string[],
  daysAgo: number,
): Promise<void> {
  if (!BACKDATABLE_TABLES.has(table)) {
    throw new BackdateNotAllowedError(table);
  }
  if (ids.length === 0) return;

  const pool = await target.resolve();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Tenant context for RLS — same contract as withTenant.
    await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [target.tenantId]);
    // `table` is allow-list-validated above; escapeIdentifier is belt-and-braces.
    await client.query(
      `UPDATE ${client.escapeIdentifier(table)}
          SET created_at = ${relativeInterval(1)}
        WHERE id = ANY($2)`,
      [daysAgo, ids],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
