// covenant — slice 4 of the production-stability roadmap.
//
// Library-only: contract validation runtime with per-environment policy
// and sliding-window violation budget. Sim-vetted V1 (Zod-backed,
// non-throwing validate, log+emit always, action precedence).

export type {
  Contract,
  Environment,
  ValidationResult,
  ViolationAction,
  ViolationBudget,
  ViolationContext,
} from './types.js';
export {
  __test_clearContractRegistry,
  listContracts,
  lookupContract,
  registerContract,
} from './registry.js';
export { __test_setEnv, validate } from './validate.js';
