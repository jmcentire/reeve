// Slice 6.5 — sub-threshold trace sampling. Public surface.

export type { SampledTrace, TraceEntry, TraceEntryOutcome } from './types.js';
export {
  __test_getActiveBufferEntries,
  recordTraceEntry,
  withTrace,
  type WithTraceOptions,
} from './sampling.js';
export { querySampledTraces, type TraceQueryFilter } from '../persistence/trace-samples.js';
