// Persistence for slice 6's alarm_state. Cluster-wide idempotency:
// claimFire returns true ONLY for the actor that won the transition.

import { getPool } from './pool.js';

export type AlarmStateRow = {
  readonly alarmId: string;
  readonly firedAt: Date;
  readonly clearedAt: Date | null;
  readonly lastObservedValue: string | null;
  readonly lastFiredBy: string | null;
};

// Atomically attempt to fire an alarm. Returns true if THIS caller's
// dispatch is the winner; false if suppressed (already firing or in
// cooldown).
//
// Transitions allowed (ON CONFLICT predicates):
//   - no row exists → INSERT (we won)
//   - row.cleared_at IS NULL (currently firing) → suppressed (false)
//   - row.cleared_at < now() - cooldown → UPDATE fired_at=now(), cleared_at=NULL (we won)
//   - row.cleared_at >= now() - cooldown → suppressed (false)
export async function tryClaimFire(args: {
  alarmId: string;
  cooldownMs: number;
  observedValue: string;
  firedBy: string;
}): Promise<boolean> {
  const pool = getPool();
  const r = await pool.query<{ alarm_id: string }>(
    `INSERT INTO alarm_state (alarm_id, fired_at, cleared_at, last_observed_value, last_fired_by)
       VALUES ($1, now(), NULL, $2, $3)
     ON CONFLICT (alarm_id) DO UPDATE
       SET fired_at = now(),
           cleared_at = NULL,
           last_observed_value = EXCLUDED.last_observed_value,
           last_fired_by = EXCLUDED.last_fired_by
       WHERE alarm_state.cleared_at IS NOT NULL
         AND alarm_state.cleared_at < now() - ($4::int || ' milliseconds')::interval
     RETURNING alarm_id`,
    [args.alarmId, args.observedValue.slice(0, 4000), args.firedBy, args.cooldownMs],
  );
  return (r.rowCount ?? 0) > 0;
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

// Mark the alarm as cleared. Returns true if there was an active row
// to clear (forensic — log when an alarm self-clears).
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
  const r = await pool.query<{
    alarm_id: string;
    fired_at: Date;
    cleared_at: Date | null;
    last_observed_value: string | null;
    last_fired_by: string | null;
  }>(
    `SELECT alarm_id, fired_at, cleared_at, last_observed_value, last_fired_by
       FROM alarm_state
      WHERE cleared_at IS NULL
      ORDER BY fired_at DESC`,
  );
  return r.rows.map((row) => ({
    alarmId: row.alarm_id,
    firedAt: row.fired_at,
    clearedAt: row.cleared_at,
    lastObservedValue: row.last_observed_value,
    lastFiredBy: row.last_fired_by,
  }));
}
