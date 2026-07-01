// Public surface of the hypervisor module.

export type { ClassifyArgs, EscalationRule } from './classifier.js';
export {
  __test_clearEscalationRules,
  applyProposerRoleEscalation,
  classifyAction,
  registerEscalationRule,
} from './classifier.js';
export { CONFIDENCE_THRESHOLDS, meetsConfidenceThreshold } from './confidence.js';
export type {
  Decision,
  DecideWithPoliciesInput,
  DecideWithPoliciesResult,
  DecisionInput,
  Phase,
  SignetPreflight,
} from './decision.js';
export { decide, decideWithPolicies, policyRationaleFields } from './decision.js';
export {
  CAPABILITY_DENIED_EVENT,
  isTenantIsolationSqlState,
  POLICY_DENIED_EVENT,
  POLICY_UNAVAILABLE_EVENT,
  policySnapshotHash,
  TENANT_ISOLATION_VIOLATION_EVENT,
} from './denial-receipts.js';
export type {
  DenialReceiptEventType,
  PolicyUnavailableReason,
  SecuritySqlstate,
} from './denial-receipts.js';
export { getCurrentPhase } from './phase.js';
export type { PolicyCheckInput, PolicyCheckResult, PolicyViolation } from './policies.js';
export { checkPolicies, hasPolicyRule, isEnforceablePolicyKey } from './policies.js';
export {
  isKnownPolicyKey,
  knownPolicyKeys,
  registerPolicySchema,
  validatePolicyValue,
} from './policy-schema.js';
export type { ActionType, ReviewClass } from './review-classes.js';
export {
  DEFAULT_REVIEW_CLASS,
  REVIEW_CLASSES,
  UNKNOWN_ACTION_REVIEW_CLASS,
} from './review-classes.js';
