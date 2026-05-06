// Slice 5 of the production-stability roadmap. Public canary surface.

export type { CanaryThreshold } from './types.js';
export {
  CanaryThresholdValidationError,
  __test_clearCanaryRegistry,
  listCanaryThresholds,
  lookupCanaryThreshold,
  registerCanaryThreshold,
} from './registry.js';
export { emitCanaryThresholdsAtStartup } from './emit-startup.js';
export {
  __test_resetDefaultCanaryRegistration,
  registerDefaultCanaryThresholds,
} from './declarations.js';
