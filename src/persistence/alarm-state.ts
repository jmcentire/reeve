// Persistence for slice 6's alarm_state. Cluster-wide idempotency:
// claimFire returns a row only to the actor that won the transition.

import { getPool } from './pool.js';

export type AlarmStateRow = {
  readonly alarmId: string;
  readonly firedAt: Date;
  readonly clearedAt: Date | null;
  readonly lastObservedValue: string | null;
  readonly lastFiredBy: string | null;
  readonly pageOperationId: string | null;
  readonly pageDeliveredAt: Date | null;
};

// Atomically attempt to fire an alarm. Returns the winning state row for this
// caller, or null if suppressed. Page actions get a stable UUID persisted in
// the same claim that created the active alarm, so retries survive restarts.
//
// Transitions allowed (ON CONFLICT predicates):
//   - no row exists -> INSERT (we won)
//   - row.cleared_at IS NULL (currently firing) -> suppressed (null)
//   - row.cleared_at < now() - cooldown -> UPDATE fired_at=now(), cleared_at=NULL (we won)
//   - row.cleared_at >= now() - cooldown -> suppressed (null)
export async function tryClaimFire(args: {
  alarmId: string;
  cooldownMs: number;
  observedValue: string;
  firedBy: string;
  pageOperationId?: string;
}): Promise<AlarmStateRow | null> {
  const pool = getPool();
  const r = await pool.query<AlarmStateRowDb>(
    `INSERT INTO alarm_state (
       alarm_id, fired_at, cleared_at, last_observed_value, last_fired_by,
       page_operation_id, page_delivered_at
     )
       VALUES ($1, now(), NULL, $2, $3, $4::uuid, NULL)
     ON CONFLICT (alarm_id) DO UPDATE
       SET fired_at = now(),
           cleared_at = NULL,
           last_observed_value = EXCLUDED.last_observed_value,
           last_fired_by = EXCLUDED.last_fired_by,
           page_operation_id = EXCLUDED.page_operation_id,
           page_delivered_at = NULL
       WHERE alarm_state.cleared_at IS NOT NULL
         AND alarm_state.cleared_at < now() - ($5::int || ' milliseconds')::interval
     RETURNING alarm_id, fired_at, cleared_at, last_observed_value, last_fired_by,
               page_operation_id, page_delivered_at`,
    [
      args.alarmId,
      args.observedValue.slice(0, 4000),
      args.firedBy,
      args.pageOperationId ?? null,
      args.cooldownMs,
    ],
  );
  const row = r.rows[0];
  return row ? rowFromDb(row) : null;
}

// True iff there is currently an active (cleared_at IS NULL) row.
// Used by the runner to decide between 'suppressed' and 'cooldown'.
export async function isCurrentlyFiring(alarmId: string): Promise<boolean> {
  const pool = getPool();
  const r = await pool.query<{ id: string }>(
    `SELECT alarm_id AS id FROM alarm_state
      WHERE alarm_id = $1 AND cleared_at IS NULL`,
    [alarmId],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function getActiveAlarm(alarmId: string): Promise<AlarmStateRow | null> {
  const pool = getPool();
  const r = await pool.query<AlarmStateRowDb>(
    `SELECT alarm_id, fired_at, cleared_at, last_observed_value, last_fired_by,
            page_operation_id, page_delivered_at
       FROM alarm_state
      WHERE alarm_id = $1 AND cleared_at IS NULL`,
    [alarmId],
  );
  const row = r.rows[0];
  return row ? rowFromDb(row) : null;
}

export async function markAlarmPageDelivered(args: {
  alarmId: string;
  pageOperationId: string;
}): Promise<boolean> {
  const pool = getPool();
  const r = await pool.query(
    `UPDATE alarm_state
        SET page_delivered_at = COALESCE(page_delivered_at, now())
      WHERE alarm_id = $1
        AND cleared_at IS NULL
        AND page_operation_id = $2::uuid`,
    [args.alarmId, args.pageOperationId],
  );
  return (r.rowCount ?? 0) > 0;
}

// Mark the alarm as cleared. Returns true if there was an active row
// to clear (forensic - log when an alarm self-clears).
export async function tryMarkCleared(alarmId: string): Promise<boolean> {
  const pool = getPool();
  const r = await pool.query(
    `UPDATE alarm_state
        SET cleared_at = now()
      WHERE alarm_id = $1 AND cleared_at IS NULL`,
    [alarmId],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function listActiveAlarms(): Promise<readonly AlarmStateRow[]> {
  const pool = getPool();
  const r = await pool.query<AlarmStateRowDb>(
    `SELECT alarm_id, fired_at, cleared_at, last_observed_value, last_fired_by,
            page_operation_id, page_delivered_at
       FROM alarm_state
      WHERE cleared_at IS NULL
      ORDER BY fired_at DESC`,
  );
  return r.rows.map(rowFromDb);
}

type AlarmStateRowDb = {
  readonly alarm_id: string;
  readonly fired_at: Date;
  readonly cleared_at: Date | null;
  readonly last_observed_value: string | null;
  readonly last_fired_by: string | null;
  readonly page_operation_id: string | null;
  readonly page_delivered_at: Date | null;
};

function rowFromDb(row: AlarmStateRowDb): AlarmStateRow {
  return {
    alarmId: row.alarm_id,
    firedAt: row.fired_at,
    clearedAt: row.cleared_at,
    lastObservedValue: row.last_observed_value,
    lastFiredBy: row.last_fired_by,
    pageOperationId: row.page_operation_id,
    pageDeliveredAt: row.page_delivered_at,
  };
}
