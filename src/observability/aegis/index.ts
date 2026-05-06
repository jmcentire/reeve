// aegis — resource budget primitive (slice 2 of the production-stability
// roadmap; first impl as a Reeve-internal module, extracts to ~/Code/aegis/
// when a second stack component depends on it).
//
// Public surface only. Implementation details live in budget.ts; types in
// types.ts; errors in errors.ts.

export { withResourceBudget, getAegisTags } from './budget.js';
export { AegisConfigError, BudgetExceededError, FallbackFailedError } from './errors.js';
export type {
  Budget,
  Fallback,
  ResourceClass,
  Tags,
  WrapArgs,
} from './types.js';
export { resourceClassRank } from './types.js';
