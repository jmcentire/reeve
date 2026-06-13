// Persistence for the operation manifest. Slice 2.5 of the production-
// stability roadmap.
//
// Sim-vetted invariants (kindex 4507ac16a8f5):
//   - `current_owner` is the LOAD-BEARING column for mutual exclusion.
//     Only the actor whose id matches current_owner can transition the
//     row to a terminal state. INSERT sets it; reconciler claims by
//     atomically swapping it under SELECT FOR UPDATE.
//   - All mark* operations are guarded by current_owner. A mark* whose
//     UPDATE returns 0 rows means another actor took the row; surface
//     that to the caller (don't silently double-execute).
//   - Manifest writes are NEVER tenant-scoped at the DB layer. Tenant
//     attribution is a metadata column for forensics / per-tenant
//     reconciliation queries.

import type { TenantId } from '../domain/types.js';
import type { ManifestRow, OperationStatus } from '../observability/operations/types.js';
import { getPool } from './pool.js';

type ManifestRowDb = {
  id: string;
  instance_id: string;
  op_id: string;
  op_kind: string;
  payload: Record<string, unknown>;
  status: OperationStatus;
  current_owner: string | null;
  tenant_id: string | null;
  started_at: Date;
  updated_at: Date;
  last_error: string | null;
  dispatch_attempted_at: Date | null;
};

function rowFromDb(r: ManifestRowDb): ManifestRow {
  return {
    id: r.id,
    instanceId: r.instance_id,
    opId: r.op_id,
    opKind: r.op_kind,
    payload: r.payload,
    status: r.status,
    currentOwner: r.current_owner,
    tenantId: r.tenant_id,
    startedAt: r.started_at,
    updatedAt: r.updated_at,
    lastError: r.last_error,
    dispatchAttemptedAt: r.dispatch_attempted_at,
  };
}

// Claim and start an operation in a single statement. Sets status =
// 'in_flight' and current_owner = $instanceId. Returns the inserted row,
// OR null if op_id already has an active row owned by someone else (race
// case: caller B raced with caller A on the same op_id; B sees null and
// must NOT proceed). The CHECK on the unique partial index enforces
// that only one active row per op_id ever exists.
export async function claimAndStart(args: {
  instanceId: string;
  opId: string;
  opKind: string;
  payload: Record<string, unknown>;
  tenantId?: TenantId;
}): Promise<ManifestRow | null> {
  const pool = getPool();
  const r = await pool.query<ManifestRowDb>(
    `INSERT INTO operation_manifest
       (instance_id, op_id, op_kind, payload, status, current_owner, tenant_id)
     VALUES ($1, $2, $3, $4::jsonb, 'in_flight', $1, $5)
     ON CONFLICT (op_id) WHERE status IN ('intent', 'in_flight', 'quarantined')
       DO NOTHING
     RETURNING *`,
    [args.instanceId, args.opId, args.opKind, JSON.stringify(args.payload), args.tenantId ?? null],
  );
  const row = r.rows[0];
  return row ? rowFromDb(row) : null;
}

// Transition to terminal `done`. Returns true if the calling owner won
// the transition; false if another owner already finished it (caller
// should treat their own attempt as superseded).
export async function markDone(opId: string, owner: string): Promise<boolean> {
  const pool = getPool();
  const r = await pool.query(
    `UPDATE operation_manifest
        SET status = 'done', updated_at = now()
      WHERE op_id = $1
        AND current_owner = $2
        AND status IN ('intent', 'in_flight')`,
    [opId, owner],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function markFailed(
  opId: string,
  owner: string,
  errorMessage: string,
): Promise<boolean> {
  const pool = getPool();
  const r = await pool.query(
    `UPDATE operation_manifest
        SET status = 'failed', updated_at = now(), last_error = $3
      WHERE op_id = $1
        AND current_owner = $2
        AND status IN ('intent', 'in_flight')`,
    [opId, owner, errorMessage.slice(0, 4000)],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function markQuarantined(
  opId: string,
  owner: string,
  reason: string,
): Promise<boolean> {
  const pool = getPool();
  const r = await pool.query(
    `UPDATE operation_manifest
        SET status = 'quarantined', updated_at = now(), last_error = $3
      WHERE op_id = $1
        AND current_owner = $2
        AND status IN ('intent', 'in_flight')`,
    [opId, owner, reason.slice(0, 4000)],
  );
  return (r.rowCount ?? 0) > 0;
}

// Keep a known-safe, vendor-backed operation retryable after a recoverable
// post-dispatch failure. The operation stays in_flight for the reconciler,
// but records the latest error for operator forensics.
export async function markRetryable(
  opId: string,
  owner: string,
  errorMessage: string,
): Promise<boolean> {
  const pool = getPool();
  const r = await pool.query(
    `UPDATE operation_manifest
        SET status = 'in_flight', updated_at = now(), last_error = $3
      WHERE op_id = $1
        AND current_owner = $2
        AND status IN ('intent', 'in_flight')`,
    [opId, owner, errorMessage.slice(0, 4000)],
  );
  return (r.rowCount ?? 0) > 0;
}

// Durable write-ahead marker for an irreversible external dispatch.
// Call immediately before the vendor request. A false return means the
// caller no longer owns the manifest row and must not dispatch.
export async function markDispatchAttempted(opId: string, owner: string): Promise<boolean> {
  const pool = getPool();
  const r = await pool.query(
    `UPDATE operation_manifest
        SET dispatch_attempted_at = COALESCE(dispatch_attempted_at, now()),
            updated_at = now()
      WHERE op_id = $1
        AND current_owner = $2
        AND status IN ('intent', 'in_flight')`,
    [opId, owner],
  );
  return (r.rowCount ?? 0) > 0;
}

// Merge recovery-relevant fields into a live manifest payload. Used when an
// operation crosses a vendor boundary in multiple steps and must persist the
// cursor between those steps (for example number ordered -> number assigned).
// A false return means another actor owns or terminalized the row.
export async function updatePayload(
  opId: string,
  owner: string,
  patch: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  const pool = getPool();
  const r = await pool.query(
    `UPDATE operation_manifest
        SET payload = payload || $3::jsonb,
            updated_at = now()
      WHERE op_id = $1
        AND current_owner = $2
        AND status IN ('intent', 'in_flight')`,
    [opId, owner, JSON.stringify(patch)],
  );
  return (r.rowCount ?? 0) > 0;
}

// Atomically claim stale rows for reconciliation. Wraps the claim in a
// transaction: SELECT FOR UPDATE SKIP LOCKED to serialize across
// reconcilers, UPDATE current_owner = $reconcilerId in the same
// transaction so the lock is held through the ownership swap. The
// caller invokes execute() OUTSIDE the transaction (commits first) so
// the lock isn't held during work; ownership is by current_owner now,
// not by the SELECT lock.
export async function claimStaleForReconcile(args: {
  olderThanMs: number;
  limit: number;
  reconcilerId: string;
}): Promise<readonly ManifestRow[]> {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Find candidate rows.
    const candidates = await client.query<{ id: string }>(
      `SELECT id
         FROM operation_manifest
        WHERE status IN ('intent', 'in_flight')
          AND updated_at < now() - ($1::int || ' milliseconds')::interval
        ORDER BY updated_at ASC
        LIMIT $2
        FOR UPDATE SKIP LOCKED`,
      [args.olderThanMs, args.limit],
    );
    const ids = candidates.rows.map((r) => r.id);
    if (ids.length === 0) {
      await client.query('COMMIT');
      return [];
    }
    // Atomically swap ownership and bump updated_at so the next
    // reconciler pass sees fresh updated_at and skips them until they
    // age out again.
    const updated = await client.query<ManifestRowDb>(
      `UPDATE operation_manifest
          SET current_owner = $1, updated_at = now()
        WHERE id = ANY($2::uuid[])
        RETURNING *`,
      [args.reconcilerId, ids],
    );
    await client.query('COMMIT');
    return updated.rows.map(rowFromDb);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// What's still in-flight on this instance? Used by the SIGTERM handler.
export async function listInFlightForInstance(instanceId: string): Promise<readonly ManifestRow[]> {
  const pool = getPool();
  const r = await pool.query<ManifestRowDb>(
    `SELECT *
       FROM operation_manifest
      WHERE instance_id = $1
        AND status IN ('intent', 'in_flight')`,
    [instanceId],
  );
  return r.rows.map(rowFromDb);
}

// Test/admin helper: count rows by status.
export async function countByStatus(status: OperationStatus): Promise<number> {
  const pool = getPool();
  const r = await pool.query<{ c: string }>(
    'SELECT count(*)::text AS c FROM operation_manifest WHERE status = $1',
    [status],
  );
  return Number(r.rows[0]?.c ?? 0);
}
