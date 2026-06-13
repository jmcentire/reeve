// Slice 0.5 — degraded-mode state machine. Public surface.

export {
  __test_clearSystemModeCache,
  getSystemMode,
  recordComponentHealth,
} from './registry.js';
export {
  applyCooldown,
  deriveMode,
  foldObservations,
} from './aggregator.js';
export { runAggregatorOnce, type AggregatorRunResult } from './runner.js';
export { runStackHealthProbe, type StackHealthProbeResult } from './probe.js';
export type {
  ComponentState,
  DegradedMode,
  StackComponent,
  StackState,
  SystemModeRead,
} from './types.js';
export { COOLDOWN_MS, STALENESS_THRESHOLD_MS } from './types.js';
