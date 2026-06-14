// Reconciler. Two callers:
//   - The startup path of every instance (TODO: not yet wired) — claims
//     and reconciles any rows it can.
//   - A scheduled cron job (TODO: pg-boss schedule) — sweeps stranded
//     rows across ALL instances older than a threshold.
//
// claimStaleForReconcile atomically swaps current_owner to this
// reconciler's id under SELECT FOR UPDATE SKIP LOCKED. Two reconcilers
// running concurrently cannot claim the same row. Once claimed, only
// THIS reconciler can mark* the row (the WHERE current_owner = $ guard
// in mark* enforces this even after the SELECT lock is released).

import {
  claimStaleForReconcile,
  markDispatchAttempted,
  markDone,
  markFailed,
  markQuarantined,
  markRetryable,
  updatePayload,
} from '../../persistence/operation-manifest.js';
import { logger } from '../logger.js';
import { lookupOperation } from './registry.js';
import type { ManifestRow, OperationExecutionContext, RecoveryProbeOutcome } from './types.js';
import {
  DeferredOperationError,
  OperationOwnershipLost,
  RecoverableDispatchError,
} from './types.js';

export type ReconcileVerdict =
  | 'recovered'
  | 'retryable'
  | 'quarantined'
  | 'failed'
  | 'unregistered'
  | 'ownership_lost';

export type ReconcileReport = {
  readonly opId: string;
  readonly opKind: string;
  readonly verdict: ReconcileVerdict;
  readonly probeOutcome?: RecoveryProbeOutcome;
  readonly error?: string;
};

let cachedReconcilerId: string | undefined;
function getReconcilerId(): string {
  if (cachedReconcilerId) return cachedReconcilerId;
  const instance = process.env.FLY_MACHINE_ID ?? process.env.HOSTNAME ?? `local-${process.pid}`;
  cachedReconcilerId = `reconciler-${instance}`;
  return cachedReconcilerId;
}

async function reconcileOne(row: ManifestRow, owner: string): Promise<ReconcileReport> {
  const def = lookupOperation(row.opKind);
  if (!def) {
    const won = await markQuarantined(
      row.opId,
      owner,
      `recovery strategy not registered for opKind=${row.opKind}`,
    );
    return {
      opId: row.opId,
      opKind: row.opKind,
      verdict: won ? 'unregistered' : 'ownership_lost',
    };
  }

  let dispatchAttempted = row.dispatchAttemptedAt !== null;
  const workingPayload: Record<string, unknown> = { ...row.payload };
  const context: OperationExecutionContext = {
    markDispatchAttempted: async () => {
      const won = await markDispatchAttempted(row.opId, owner);
      if (!won) {
        throw new OperationOwnershipLost(row.opId, owner);
      }
      dispatchAttempted = true;
    },
    updatePayload: async (patch) => {
      const won = await updatePayload(row.opId, owner, patch);
      if (!won) {
        throw new OperationOwnershipLost(row.opId, owner);
      }
      Object.assign(workingPayload, patch);
    },
  };

  const quarantineUnknown = async (
    reason: string,
    probeOutcome: RecoveryProbeOutcome,
  ): Promise<ReconcileReport> => {
    if (def.onUnknownOutcome) {
      await def.onUnknownOutcome(row.payload, new Error(reason)).catch((hookErr) => {
        logger.error(
          {
            opId: row.opId,
            opKind: row.opKind,
            hookError: hookErr instanceof Error ? hookErr.message : String(hookErr),
          },
          'operations.onUnknownOutcome_error',
        );
      });
    }
    const won = await markQuarantined(row.opId, owner, reason);
    return {
      opId: row.opId,
      opKind: row.opKind,
      verdict: won ? 'quarantined' : 'ownership_lost',
      probeOutcome,
    };
  };

  switch (def.recovery.kind) {
    case 'idempotent_retry': {
      try {
        await def.execute(row.payload, context);
        const won = await markDone(row.opId, owner);
        return {
          opId: row.opId,
          opKind: row.opKind,
          verdict: won ? 'recovered' : 'ownership_lost',
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const won = await markFailed(row.opId, owner, message);
        return {
          opId: row.opId,
          opKind: row.opKind,
          verdict: won ? 'failed' : 'ownership_lost',
          error: message,
        };
      }
    }

    case 'check_then_retry':
    case 'reconcile': {
      const probe =
        def.recovery.kind === 'check_then_retry' ? def.recovery.check : def.recovery.reconcile;
      let outcome: RecoveryProbeOutcome;
      try {
        // check_then_retry is local-state-only, so a post-dispatch row is
        // ambiguous and must quarantine. reconcile is explicitly vendor-backed:
        // it may inspect vendor state after dispatch and resume only when the
        // op-specific probe can prove a safe continuation.
        const canProbeAfterDispatch = def.recovery.kind === 'reconcile';
        outcome =
          row.dispatchAttemptedAt !== null && !canProbeAfterDispatch
            ? 'unknown'
            : await probe(workingPayload);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const won = await markQuarantined(row.opId, owner, `probe threw: ${message}`);
        return {
          opId: row.opId,
          opKind: row.opKind,
          verdict: won ? 'quarantined' : 'ownership_lost',
          error: message,
        };
      }

      if (outcome === 'done') {
        const won = await markDone(row.opId, owner);
        return {
          opId: row.opId,
          opKind: row.opKind,
          verdict: won ? 'recovered' : 'ownership_lost',
          probeOutcome: outcome,
        };
      }
      if (outcome === 'failed') {
        const won = await markFailed(row.opId, owner, 'probe returned failed');
        return {
          opId: row.opId,
          opKind: row.opKind,
          verdict: won ? 'failed' : 'ownership_lost',
          probeOutcome: outcome,
        };
      }
      if (outcome === 'not_started') {
        try {
          await def.execute(workingPayload, context);
          const won = await markDone(row.opId, owner);
          return {
            opId: row.opId,
            opKind: row.opKind,
            verdict: won ? 'recovered' : 'ownership_lost',
            probeOutcome: outcome,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (err instanceof DeferredOperationError) {
            const won = await markRetryable(row.opId, owner, message);
            return {
              opId: row.opId,
              opKind: row.opKind,
              verdict: won ? 'retryable' : 'ownership_lost',
              probeOutcome: outcome,
              error: message,
            };
          }
          if (err instanceof RecoverableDispatchError && def.recovery.kind === 'reconcile') {
            const won = await markRetryable(row.opId, owner, message);
            return {
              opId: row.opId,
              opKind: row.opKind,
              verdict: won ? 'retryable' : 'ownership_lost',
              probeOutcome: outcome,
              error: message,
            };
          }
          if (dispatchAttempted) {
            return quarantineUnknown(message, outcome);
          }
          const won = await markFailed(row.opId, owner, message);
          return {
            opId: row.opId,
            opKind: row.opKind,
            verdict: won ? 'failed' : 'ownership_lost',
            probeOutcome: outcome,
            error: message,
          };
        }
      }
      // outcome === 'unknown'
      return quarantineUnknown('probe returned unknown', outcome);
    }

    case 'quarantine': {
      const won = await markQuarantined(
        row.opId,
        owner,
        'opKind declares quarantine-only recovery',
      );
      return {
        opId: row.opId,
        opKind: row.opKind,
        verdict: won ? 'quarantined' : 'ownership_lost',
      };
    }
  }
}

export async function reconcileStaleOperations(args: {
  olderThanMs?: number;
  limit?: number;
  reconcilerId?: string;
}): Promise<readonly ReconcileReport[]> {
  const olderThanMs = args.olderThanMs ?? 5 * 60_000; // 5 min default
  const limit = args.limit ?? 100;
  const owner = args.reconcilerId ?? getReconcilerId();
  const rows = await claimStaleForReconcile({ olderThanMs, limit, reconcilerId: owner });
  const reports: ReconcileReport[] = [];
  for (const row of rows) {
    const r = await reconcileOne(row, owner);
    reports.push(r);
    logger.info(
      {
        opId: r.opId,
        opKind: r.opKind,
        verdict: r.verdict,
        probeOutcome: r.probeOutcome,
        error: r.error,
        reconcilerId: owner,
      },
      'operations.reconcile',
    );
  }
  return reports;
}
