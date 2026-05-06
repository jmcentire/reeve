// recordOperation — wrap function for slice 2.5. The contract:
//   1. claimAndStart() in a single SQL atomic — INSERT ... ON CONFLICT
//      DO NOTHING. If the row already exists for this op_id (active),
//      we lose the race and refuse to proceed. Caller sees
//      OperationOwnershipLost.
//   2. await fn(payload).
//   3. On clean return: markDone(opId, owner). If markDone returns
//      false (someone reassigned ownership while we were running),
//      surface OperationOwnershipLost — the work happened, but
//      another actor (probably a reconciler that thought we were
//      dead) now owns the bookkeeping.
//   4. On throw: markFailed; same ownership-lost semantics.
//
// recordOperation does NOT wrap with aegis. Callers compose:
//   recordOperation({ opId, opKind, payload, fn: async () =>
//     withResourceBudget({ ... }, signal => realWork(signal))
//   });
// This keeps the two concerns orthogonal: aegis bounds the work; the
// manifest bounds the recovery story.

import type { TenantId } from '../../domain/types.js';
import { claimAndStart, markDone, markFailed } from '../../persistence/operation-manifest.js';
import { logger } from '../logger.js';
import { lookupOperation } from './registry.js';
import { OperationOwnershipLost } from './types.js';

let cachedInstanceId: string | undefined;
function getInstanceId(): string {
  if (cachedInstanceId) return cachedInstanceId;
  cachedInstanceId = process.env.FLY_MACHINE_ID ?? process.env.HOSTNAME ?? `local-${process.pid}`;
  return cachedInstanceId;
}

export async function recordOperation<T>(args: {
  opId: string;
  opKind: string;
  payload: Record<string, unknown>;
  tenantId?: TenantId;
  fn: (payload: Readonly<Record<string, unknown>>) => Promise<T>;
}): Promise<T> {
  if (!lookupOperation(args.opKind)) {
    throw new Error(
      `operations: opKind=${args.opKind} not registered. Call registerOperation() first; recovery is impossible without a registered RecoveryStrategy.`,
    );
  }

  const instanceId = getInstanceId();
  const claimed = await claimAndStart({
    instanceId,
    opId: args.opId,
    opKind: args.opKind,
    payload: args.payload,
    ...(args.tenantId !== undefined ? { tenantId: args.tenantId } : {}),
  });
  if (!claimed) {
    // Another actor already has an active row for this op_id. Refuse
    // to run fn — the rightful owner will (or did) handle it.
    throw new OperationOwnershipLost(args.opId, instanceId);
  }

  try {
    const result = await args.fn(args.payload);
    const won = await markDone(args.opId, instanceId);
    if (!won) {
      // Reconciler reassigned ownership while we were running. The fn
      // SUCCEEDED but the bookkeeping is no longer ours; the rightful
      // owner will finish. Surface this to the caller.
      logger.warn(
        { opId: args.opId, owner: instanceId, opKind: args.opKind },
        'operations.markDone_lost_ownership',
      );
      throw new OperationOwnershipLost(args.opId, instanceId);
    }
    return result;
  } catch (err) {
    if (err instanceof OperationOwnershipLost) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const won = await markFailed(args.opId, instanceId, message).catch((markErr) => {
      logger.error(
        {
          opId: args.opId,
          opKind: args.opKind,
          markError: markErr instanceof Error ? markErr.message : String(markErr),
        },
        'operations.markFailed_error',
      );
      return false;
    });
    if (!won) {
      logger.warn(
        { opId: args.opId, owner: instanceId, opKind: args.opKind },
        'operations.markFailed_lost_ownership',
      );
    }
    throw err;
  }
}

// parkForReconcile — write an in_flight row WITHOUT executing fn. Used
// by callers (slice 3 baton emit) that have already attempted the work
// synchronously, observed a transient failure, and want the reconciler
// to retry on the next pass. The caller's idempotent_retry strategy
// re-invokes the registered execute() at reconcile time.
//
// Returns true on successful park; false if a row for this op_id is
// already active (caller has nothing to do — someone else owns it).
export async function parkForReconcile(args: {
  opId: string;
  opKind: string;
  payload: Record<string, unknown>;
  tenantId?: TenantId;
}): Promise<boolean> {
  if (!lookupOperation(args.opKind)) {
    throw new Error(
      `operations: opKind=${args.opKind} not registered. parkForReconcile requires a registered RecoveryStrategy so the reconciler can act on the row.`,
    );
  }
  const instanceId = getInstanceId();
  const row = await claimAndStart({
    instanceId,
    opId: args.opId,
    opKind: args.opKind,
    payload: args.payload,
    ...(args.tenantId !== undefined ? { tenantId: args.tenantId } : {}),
  });
  return row !== null;
}
