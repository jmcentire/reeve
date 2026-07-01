// Slice 3 of the production-stability roadmap. Sim-vetted (round 1).
//
// Baton emit with sync-fast-path + lazy manifest fallback. Per-call
// budget via aegis (slice 2). Schema-version-aware reconciler (older
// reconcilers quarantine newer-schema events instead of malforming them).

export type {
  BatonClient,
  BatonEmitResult,
  BatonEvent,
} from './types.js';
export {
  BatonClientError,
  BatonNetworkError,
  BatonServerError,
  CURRENT_BATON_SCHEMA_VERSION,
} from './types.js';
export { HttpBatonClient, type HttpBatonClientConfig } from './http-client.js';
export { MemoryBatonClient, type MemoryBatonMode } from './memory-client.js';
export {
  HttpBatonTaintClient,
  type BatonTaintClient,
  type BatonTaintDrain,
  type BatonTaintViolation,
  type HttpBatonTaintClientConfig,
} from './taint-client.js';
export {
  BatonTaintPersistError,
  observeBatonTaintViolations,
  type TaintObservationResult,
} from './taint-violations.js';
export {
  BATON_EMIT_OP_KIND,
  __test_resetBatonEmitRegistration,
  emitToBaton,
  registerBatonEmitOpKind,
  type EmitOptions,
} from './emit.js';
export {
  BATON_EVENT_CONTRACT_ID,
  __test_resetBatonEventContractRegistration,
  registerBatonEventContract,
} from './contract.js';
