// Persistence for slice 4's contract_violations sliding-window table.
// Append-only; pruned by a cron job after the longest budget window.

import type { TenantId } from '../domain/types.js';
import { getPool } from './pool.js';

export async function insertViolation(args: {
  contractId: string;
  environment: string;
  direction: 'in' | 'out';
  reason: string;
  tenantId?: TenantId;
  correlationId?: string;
}): Promise<void> {
  const pool = getPool();
  await pool.query(
    `INSERT INTO contract_violations
       (contract_id, environment, direction, reason, tenant_id, correlation_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      args.contractId,
      args.environment,
      args.direction,
      args.reason.slice(0, 4000),
      args.tenantId ?? null,
      args.correlationId ?? null,
    ],
  );
}

// Count violations in the sliding window. Used by budget enforcement —
// "have we exceeded threshold in the last windowMs?"
export async function countRecentViolations(args: {
  contractId: string;
  environment: string;
  windowMs: number;
}): Promise<number> {
  const pool = getPool();
  const r = await pool.query<{ c: string }>(
    `SELECT count(*)::text AS c
       FROM contract_violations
      WHERE contract_id = $1
        AND environment = $2
        AND observed_at > now() - ($3::int || ' milliseconds')::interval`,
    [args.contractId, args.environment, args.windowMs],
  );
  return Number(r.rows[0]?.c ?? 0);
}

export async function pruneOldViolations(olderThanMs: number): Promise<number> {
  const pool = getPool();
  const r = await pool.query(
    `DELETE FROM contract_violations
       WHERE observed_at < now() - ($1::int || ' milliseconds')::interval`,
    [olderThanMs],
  );
  return r.rowCount ?? 0;
}
