// Persistence for slice 6.5 trace_samples. One INSERT per sampled
// request — keeps write rate manageable.

import type { TenantId } from '../domain/types.js';
import type { TraceEntry } from '../tracing/types.js';
import { getPool } from './pool.js';

export async function insertSampledTrace(args: {
  tenantId?: TenantId;
  op: string;
  correlationId?: string;
  outcome: string;
  elapsedMs: number;
  entries: readonly TraceEntry[];
  startedAt: Date;
}): Promise<void> {
  const pool = getPool();
  await pool.query(
    `INSERT INTO trace_samples
       (tenant_id, op, correlation_id, outcome, elapsed_ms, entries, started_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [
      args.tenantId ?? null,
      args.op,
      args.correlationId ?? null,
      args.outcome,
      Math.round(args.elapsedMs),
      JSON.stringify(args.entries),
      args.startedAt,
    ],
  );
}

export type TraceQueryFilter = {
  readonly tenantId?: TenantId;
  readonly op?: string;
  readonly outcome?: string;
  readonly sinceMs?: number;
  readonly limit?: number;
};

export async function querySampledTraces(filter: TraceQueryFilter): Promise<
  readonly {
    id: string;
    op: string;
    outcome: string;
    elapsedMs: number;
    entries: readonly TraceEntry[];
    endedAt: Date;
  }[]
> {
  const pool = getPool();
  const sinceMs = filter.sinceMs ?? 60 * 60_000;
  const conditions: string[] = ["ended_at > now() - ($1::int || ' milliseconds')::interval"];
  const params: unknown[] = [sinceMs];
  if (filter.tenantId) {
    params.push(filter.tenantId);
    conditions.push(`tenant_id = $${params.length}`);
  }
  if (filter.op) {
    params.push(filter.op);
    conditions.push(`op = $${params.length}`);
  }
  if (filter.outcome) {
    params.push(filter.outcome);
    conditions.push(`outcome = $${params.length}`);
  }
  params.push(filter.limit ?? 100);
  const r = await pool.query<{
    id: string;
    op: string;
    outcome: string;
    elapsed_ms: number;
    entries: TraceEntry[];
    ended_at: Date;
  }>(
    `SELECT id, op, outcome, elapsed_ms, entries, ended_at
       FROM trace_samples
      WHERE ${conditions.join(' AND ')}
      ORDER BY ended_at DESC
      LIMIT $${params.length}`,
    params,
  );
  return r.rows.map((row) => ({
    id: row.id,
    op: row.op,
    outcome: row.outcome,
    elapsedMs: row.elapsed_ms,
    entries: row.entries,
    endedAt: row.ended_at,
  }));
}
