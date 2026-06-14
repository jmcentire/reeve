// Operation manifest types. Slice 2.5 of the production-stability
// roadmap. Per-op recovery strategies declared at registration; the
// manifest table records intent + completion so a reconciler can decide
// retry / reconcile / quarantine without re-reading vendor responses.
//
// Sim-vetted design (kindex node 4507ac16a8f5). Per-op recovery is the
// load-bearing claim — graceful shutdown is one consumer of this primitive.

export type OperationStatus = 'intent' | 'in_flight' | 'done' | 'failed' | 'quarantined';

// Outcome of a check_then_retry's check() or a reconcile's reconcile().
//   done        — the side-effect already happened; mark op as done, no retry
//   not_started — the side-effect did not happen; safe to retry execute()
//   unknown     — could not determine; quarantine for human review
//   failed      — the side-effect failed permanently; mark failed, do not retry
export type RecoveryProbeOutcome = 'done' | 'not_started' | 'unknown' | 'failed';

// Per-op recovery strategy. Declared at registration; consulted by the
// reconciler when an intent/in_flight row is found stale.
export type RecoveryStrategy =
  // Vendor dedupes by idempotency key (e.g., SendGrid by message_id, Stripe
  // by idempotency_key). Reconciler can simply re-invoke execute(); a second
  // execution is a no-op upstream.
  | { readonly kind: 'idempotent_retry' }
  // Vendor does NOT dedupe automatically, but the local state machine can
  // tell us whether the op happened. The reconciler calls check(); if 'done'
  // it marks done; if 'not_started' it re-invokes execute(); if 'unknown'
  // it quarantines.
  | {
      readonly kind: 'check_then_retry';
      readonly check: (payload: Readonly<Record<string, unknown>>) => Promise<RecoveryProbeOutcome>;
    }
  // Same as check_then_retry, but the source of truth is the VENDOR (e.g.,
  // 'is this charge in Stripe?'). Conceptually identical at this layer; we
  // keep the distinction for documentation.
  | {
      readonly kind: 'reconcile';
      readonly reconcile: (
        payload: Readonly<Record<string, unknown>>,
      ) => Promise<RecoveryProbeOutcome>;
    }
  // No automatic recovery is safe. Always go to human review.
  | { readonly kind: 'quarantine' };

export type OperationDefinition = {
  // Stable kind identifier (e.g., 'stripe.charges.create', 'reeve.outbound.email').
  // Used to look up the registered recovery strategy at reconcile time.
  readonly opKind: string;
  // The work itself. Receives the payload it was registered with;
  // returns a result that gets logged for observability (not stored
  // beyond `done`).
  readonly execute: (
    payload: Readonly<Record<string, unknown>>,
    context?: OperationExecutionContext,
  ) => Promise<unknown>;
  readonly recovery: RecoveryStrategy;
  // Optional action-type-specific terminalization for an ambiguous
  // post-dispatch failure. The manifest is still quarantined by the
  // operations layer; this hook lets the owning domain record that the
  // action cannot be safely auto-retried.
  readonly onUnknownOutcome?: (
    payload: Readonly<Record<string, unknown>>,
    error: Readonly<Error>,
  ) => Promise<void>;
};

// Passed to operation executors that have an irreversible external side
// effect. Call markDispatchAttempted immediately before the vendor call.
// If the executor throws after this marker, the operation is quarantined
// instead of failed/retried.
export type OperationExecutionContext = {
  readonly markDispatchAttempted: () => Promise<void>;
  // Persist recovery-relevant state before the next irreversible step.
  // The patch is merged into operation_manifest.payload and is guarded by
  // current_owner, so another actor cannot overwrite a claimed operation's
  // recovery cursor.
  readonly updatePayload: (patch: Readonly<Record<string, unknown>>) => Promise<void>;
};

export type ManifestRow = {
  readonly id: string;
  readonly instanceId: string;
  readonly opId: string;
  readonly opKind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly status: OperationStatus;
  // The actor allowed to transition this row. Set at INSERT to the
  // creating instance; reassigned by the reconciler when it claims a
  // stale row.
  readonly currentOwner: string | null;
  readonly tenantId: string | null;
  readonly startedAt: Date;
  readonly updatedAt: Date;
  readonly lastError: string | null;
  readonly dispatchAttemptedAt: Date | null;
};

// Thrown when a caller's mark*() returns 0 rows because another owner
// has already transitioned the operation. Recovery: log and bail; the
// rightful owner will (or already did) finish.
export class OperationOwnershipLost extends Error {
  override readonly name = 'OperationOwnershipLost';
  constructor(
    readonly opId: string,
    readonly owner: string,
  ) {
    super(`operations: ownership lost for op_id=${opId} owner=${owner}; another actor has the row`);
  }
}

// Thrown only when an operation crossed an irreversible vendor boundary but
// persisted enough vendor cursor state to resume safely under an explicit
// vendor-backed reconcile strategy. The manifest remains in_flight for the
// reconciler instead of being terminalized as ambiguous.
export class RecoverableDispatchError extends Error {
  override readonly name = 'RecoverableDispatchError';
}

// Thrown by an operation executor when the work has not crossed an
// irreversible boundary, but a current safety gate says it must wait.
// Unlike a failure, this is safe to keep in_flight and retry after the
// reconciler's stale threshold expires.
export class DeferredOperationError extends Error {
  override readonly name = 'DeferredOperationError';
}
