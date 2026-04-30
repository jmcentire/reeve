// Public surface of the hypervisor module.

export { applyProposerRoleEscalation, classifyAction } from './classifier.js';
export { CONFIDENCE_THRESHOLDS, meetsConfidenceThreshold } from './confidence.js';
export type {
  Decision,
  DecideWithPoliciesInput,
  DecideWithPoliciesResult,
  DecisionInput,
  Phase,
  SignetPreflight,
} from './decision.js';
export { decide, decideWithPolicies } from './decision.js';
export { getCurrentPhase } from './phase.js';
export type { PolicyCheckInput, PolicyViolation } from './policies.js';
export { checkPolicies } from './policies.js';
export type { ActionType, ReviewClass } from './review-classes.js';
export {
  DEFAULT_REVIEW_CLASS,
  REVIEW_CLASSES,
  UNKNOWN_ACTION_REVIEW_CLASS,
} from './review-classes.js';
