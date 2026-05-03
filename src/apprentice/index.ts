// Public surface of reeve's apprentice integration. Importers should
// only depend on these exports; the HTTP and memory implementations
// are implementation details that should not leak.

export {
  __test_resetApprenticeClient,
  __test_setApprenticeClient,
  type ApprenticeClient,
  getApprenticeClient,
} from './client.ts';

export { MemoryApprenticeClient } from './memory.ts';

export { emitDecisionFeedback } from './feedback.ts';

export {
  type ApprenticePhase,
  ApprenticeError,
  type FeedbackRecord,
  type FeedbackResponse,
  type FeedbackType,
  type RunInput,
  type RunResult,
  type RunSource,
  type RunStatus,
  type SkillName,
  type SkillStatus,
  type StatusReport,
  skillNameFor,
} from './types.ts';
