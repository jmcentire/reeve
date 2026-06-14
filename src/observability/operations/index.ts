// Operation manifest — slice 2.5 of the production-stability roadmap.
//
// Per-op recovery strategies declared at registration; manifest table
// records intent + completion so a reconciler can decide retry /
// reconcile / quarantine. Graceful-shutdown protocol is one consumer.

export { registerOperation, lookupOperation, listRegisteredOperations } from './registry.js';
export { parkForReconcile, recordOperation } from './wrap.js';
export { reconcileStaleOperations } from './reconcile.js';
export {
  __test_resetDraining,
  beginGracefulShutdown,
  drainingMiddleware,
  isDraining,
} from './shutdown.js';
export type {
  ManifestRow,
  OperationExecutionContext,
  OperationDefinition,
  OperationStatus,
  RecoveryProbeOutcome,
  RecoveryStrategy,
} from './types.js';
export {
  DeferredOperationError,
  OperationOwnershipLost,
  RecoverableDispatchError,
} from './types.js';
