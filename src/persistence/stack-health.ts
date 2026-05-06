// Persistence for slice 0.5's stack-health state machine. Two tables:
//   - component_health: append-only observations
//   - system_mode: singleton (id='current') updated by the aggregator
//
// Not tenant-scoped; instance/component-scoped.

import type {
  ComponentState,
  DegradedMode,
  StackComponent,
  StackState,
} from '../observability/stack-health/types.js';
import { getPool } from './pool.js';

export type ComponentHealthRow = {
  readonly instanceId: string;
  readonly component: string;
  readonly state: string;
  readonly detail: string | null;
  readonly observedAt: Date;
};

export type SystemModeRow = {
  readonly mode: DegradedMode;
  readonly stackState: StackState;
  readonly derivedAt: Date;
  readonly derivedBy: string;
};

export async function recordComponentHealthRow(args: {
  instanceId: string;
  component: StackComponent | string;
  state: ComponentState | string;
  detail?: string;
}): Promise<void> {
  const pool = getPool();
  await pool.query(
    `INSERT INTO component_health (instance_id, component, state, detail)
       VALUES ($1, $2, $3, $4)`,
    [args.instanceId, args.component, args.state, args.detail ?? null],
  );
}

// Latest observation per (instance, component) across all instances,
// FILTERED to recent rows. Sim-vetted: a stale "healthy" observation
// from a dead instance must NOT fold into the aggregator as if the
// component were currently healthy. The maxAgeMs filter (5 min default)
// eliminates dead-instance ghosts.
export async function readLatestObservations(
  maxAgeMs = 5 * 60_000,
): Promise<readonly ComponentHealthRow[]> {
  const pool = getPool();
  const r = await pool.query<{
    instance_id: string;
    component: string;
    state: string;
    detail: string | null;
    observed_at: Date;
  }>(
    `SELECT DISTINCT ON (component, instance_id)
            instance_id, component, state, detail, observed_at
       FROM component_health
      WHERE observed_at > now() - ($1::int || ' milliseconds')::interval
      ORDER BY component, instance_id, observed_at DESC`,
    [maxAgeMs],
  );
  return r.rows.map((row) => ({
    instanceId: row.instance_id,
    component: row.component,
    state: row.state,
    detail: row.detail,
    observedAt: row.observed_at,
  }));
}

export async function readSystemMode(): Promise<SystemModeRow | null> {
  const pool = getPool();
  const r = await pool.query<{
    mode: DegradedMode;
    stack_state: StackState;
    derived_at: Date;
    derived_by: string;
  }>(`SELECT mode, stack_state, derived_at, derived_by FROM system_mode WHERE id = 'current'`);
  const row = r.rows[0];
  if (!row) return null;
  return {
    mode: row.mode,
    stackState: row.stack_state,
    derivedAt: row.derived_at,
    derivedBy: row.derived_by,
  };
}

export async function writeSystemMode(args: {
  mode: DegradedMode;
  stackState: StackState;
  derivedBy: string;
  derivedAt?: Date;
}): Promise<void> {
  const pool = getPool();
  await pool.query(
    `INSERT INTO system_mode (id, mode, stack_state, derived_at, derived_by)
       VALUES ('current', $1, $2::jsonb, COALESCE($4::timestamptz, now()), $3)
     ON CONFLICT (id) DO UPDATE
       SET mode = EXCLUDED.mode,
           stack_state = EXCLUDED.stack_state,
           derived_at = EXCLUDED.derived_at,
           derived_by = EXCLUDED.derived_by`,
    [args.mode, JSON.stringify(args.stackState), args.derivedBy, args.derivedAt ?? null],
  );
}

// Test/admin: prune component_health rows older than threshold to keep
// the table from growing unbounded. Cron-scheduled in production.
export async function pruneOldObservations(olderThanMs: number): Promise<number> {
  const pool = getPool();
  const r = await pool.query(
    `DELETE FROM component_health
       WHERE observed_at < now() - ($1::int || ' milliseconds')::interval`,
    [olderThanMs],
  );
  return r.rowCount ?? 0;
}
