// Pure predicates over OperatorRole. Consumed by web routes (gating
// handlers, e.g. "only owners can edit policies") and by review-queue
// projections (which entries each role sees). The hypervisor's
// apprentice-escalation lives in `hypervisor/classifier.ts` because it
// depends on ReviewClass, which the dependency rules keep out of domain/.
//
// Keeping these as pure functions on the role string (no side effects, no
// DB) means they're cheap to call from anywhere and trivial to unit test.
//
// Action categories: orthogonal to ReviewClass. ReviewClass measures
// strictness (how careful the hypervisor must be); Category measures
// kind (work vs financial vs policy vs restricted-ops). Category drives
// role-scoped UI visibility — a bookkeeper's queue shows only financial
// proposals, a journeyman's shows only work.

import {
  type DataScope,
  canGrantAnyDataAccess,
  canGrantDataAccess,
  parseDataScope,
} from './privilege-context.js';
import type { OperatorRole } from './types.js';

// 'unclassified' is the FAIL-CLOSED category for any action type this build
// does not recognize as first-party and no plugin has registered a category
// for. It is visible/decidable to the owner only (read_only may view but
// never decide) and is NOT in any of apprentice/journeyman/bookkeeper's
// sets. This makes actionCategoryFor fail SAFE — symmetric with the
// hypervisor's UNKNOWN_ACTION_REVIEW_CLASS='sensitive'. Before this, an
// unrecognized (e.g. plugin-contributed, possibly money-moving) action type
// fell to 'work', the MOST permissive category, so an apprentice could view
// and approve it (GAP-3 authorization-isolation fail-open, DeepSec
// 5db51833fa48).
export type ActionCategory =
  | 'work'
  | 'financial'
  | 'policy'
  | 'restricted_op'
  | 'data_access'
  | 'unclassified';

// The fail-closed default, exported so the intent is nameable at call sites
// and tests.
export const UNCLASSIFIED_ACTION_CATEGORY: ActionCategory = 'unclassified';

// First-party action types by category. These sets are the authoritative
// enumeration; FIRST_PARTY_ACTION_CATEGORIES below composes them into the
// resolution map. Adding a first-party action type means adding it to the
// right set here (or, for a plugin, calling registerActionCategory).
const WORK_ACTION_TYPES: ReadonlySet<string> = new Set([
  'send_email_reply',
  'send_sms_reply',
  'send_appointment_confirmation',
  'send_faq_reply',
  'book_appointment',
  'reschedule_appointment',
  'cancel_appointment',
  'propose_supply_pickup_run',
  // Synthetic "a human should look" action; work-shaped (any doer role can
  // raise it) but always sensitive review-class.
  'flag_for_human_review',
  // Public-web booking request — untrusted, sensitive review class, but a
  // work-category item the scheduling roles triage.
  'request_appointment',
  // Downstream projection of an already-governed booking into the FSM.
  'sync_booking_to_fsm',
]);

const FINANCIAL_ACTION_TYPES: ReadonlySet<string> = new Set([
  'issue_refund',
  'reply_to_dispute',
  'send_payment_reminder',
  'send_quote',
  'propose_pricing_model',
]);

const POLICY_ACTION_TYPES: ReadonlySet<string> = new Set(['set_tenant_policy']);

const DATA_ACCESS_ACTION_TYPES: ReadonlySet<string> = new Set(['access_request']);

const RESTRICTED_OP_ACTION_TYPES: ReadonlySet<string> = new Set([
  'close_account',
  'export_data',
  'grant_capability',
]);

// Authoritative first-party action_type → category map. This is the
// "registry" for first-party types — the direct analogue of
// DEFAULT_REVIEW_CLASS in hypervisor/review-classes.ts. EVERY first-party
// action type resolves here, never via the fail-closed fallback. Composed
// from the sets above so the enumeration stays single-sourced; a type
// accidentally placed in two sets is a loud module-load crash (a first-party
// mis-categorization bug we want to fail on, not silently resolve).
const FIRST_PARTY_ACTION_CATEGORIES: ReadonlyMap<string, ActionCategory> = (() => {
  const map = new Map<string, ActionCategory>();
  const seed = (types: ReadonlySet<string>, category: ActionCategory): void => {
    for (const type of types) {
      if (map.has(type)) {
        throw new Error(
          `operator-authority: first-party action type '${type}' is assigned to more than one category`,
        );
      }
      map.set(type, category);
    }
  };
  seed(WORK_ACTION_TYPES, 'work');
  seed(FINANCIAL_ACTION_TYPES, 'financial');
  seed(POLICY_ACTION_TYPES, 'policy');
  seed(DATA_ACCESS_ACTION_TYPES, 'data_access');
  seed(RESTRICTED_OP_ACTION_TYPES, 'restricted_op');
  return map;
})();

// Plugin-contributed category overlay (GAP-3). Parallel to the review-class
// overlay: first-party categories live in the static map above (checked
// first), plugins register here. Kept OUT of the first-party map so the
// test-reset hook can clear plugin state without wiping first-party
// categories — important because the test runner shares module state across
// files (vitest isolate:false).
const actionCategoryOverlay = new Map<string, ActionCategory>();

// Register a plugin-contributed action type's category. Throws on a
// first-party-reserved collision OR an overlay duplicate (GAP-4 collision
// guard, mirroring the low-level registries): a plugin silently claiming a
// core category, or two plugins claiming the same action type, is
// capability-shadowing and must fail loudly at load time.
export function registerActionCategory(actionType: string, category: ActionCategory): void {
  if (FIRST_PARTY_ACTION_CATEGORIES.has(actionType)) {
    throw new Error(
      `operator-authority: action type '${actionType}' is a reserved first-party type; its category cannot be overridden`,
    );
  }
  if (actionCategoryOverlay.has(actionType)) {
    throw new Error(
      `operator-authority: category for action type '${actionType}' already registered`,
    );
  }
  actionCategoryOverlay.set(actionType, category);
}

// Exported for tests that want to reset plugin-registered categories.
// Clears ONLY the overlay; first-party categories are static and survive.
export function __test_clearActionCategoryOverlay(): void {
  actionCategoryOverlay.clear();
}

// Maps an action_type to its category. First-party types resolve from the
// static registry; plugin-contributed types from the overlay; anything else
// falls back to the FAIL-CLOSED 'unclassified' category (owner-only). This
// is symmetric with defaultReviewClassFor's 'sensitive' fallback: an action
// type reeve doesn't recognize is never treated as low-sensitivity 'work'.
export function actionCategoryFor(actionType: string): ActionCategory {
  const firstParty = FIRST_PARTY_ACTION_CATEGORIES.get(actionType);
  if (firstParty !== undefined) return firstParty;
  const overlay = actionCategoryOverlay.get(actionType);
  if (overlay !== undefined) return overlay;
  return UNCLASSIFIED_ACTION_CATEGORY;
}

// Roles that propose work-shaped actions: send messages, schedule jobs,
// create invoices. Bookkeepers handle money but not customer-facing work;
// read-only operators propose nothing.
const WORK_ACTION_ROLES: ReadonlySet<OperatorRole> = new Set(['owner', 'journeyman', 'apprentice']);

// Roles that propose financial actions: refunds, write-offs, payment
// reconciliation. Bookkeepers are financial-operations specialists.
const FINANCIAL_ACTION_ROLES: ReadonlySet<OperatorRole> = new Set(['owner', 'bookkeeper']);

// Only owners propose policy changes — pricing rules, refund caps,
// hypervisor thresholds, plugin install/uninstall. The principle: there
// is exactly one operator per tenant who can change the rules of the
// system, and they are the legal merchant of record.
export function canProposePolicyChanges(role: OperatorRole): boolean {
  return role === 'owner';
}

export function canProposeWorkActions(role: OperatorRole): boolean {
  return WORK_ACTION_ROLES.has(role);
}

export function canProposeFinancialActions(role: OperatorRole): boolean {
  return FINANCIAL_ACTION_ROLES.has(role);
}

export function canRequestDataAccess(role: OperatorRole): boolean {
  return role !== 'read_only';
}

// Customer messages contain PII and trade context that journeyman and
// apprentice need (they're the ones doing the work) but bookkeepers do
// not. Read-only operators (outside accountants, compliance reviewers)
// see redacted projections only — full-fidelity messages stay inside the
// roles that have a reason to read them.
export function canSeeCustomerMessages(role: OperatorRole): boolean {
  return role !== 'bookkeeper' && role !== 'read_only';
}

export function canSeeFinancials(role: OperatorRole): boolean {
  return role === 'owner' || role === 'bookkeeper' || role === 'read_only';
}

// Review-queue scope. Owners and read-only operators see everything;
// journeymen see operations-related items plus their own; apprentices
// see only their own; bookkeepers see only financial items.
export type ReviewQueueScope =
  | { readonly kind: 'all' }
  | { readonly kind: 'own_plus_operations' }
  | { readonly kind: 'own_only' }
  | { readonly kind: 'financial_only' };

export function reviewQueueScopeFor(role: OperatorRole): ReviewQueueScope {
  switch (role) {
    case 'owner':
    case 'read_only':
      return { kind: 'all' };
    case 'journeyman':
      return { kind: 'own_plus_operations' };
    case 'apprentice':
      return { kind: 'own_only' };
    case 'bookkeeper':
      return { kind: 'financial_only' };
  }
}

// Action categories visible to a role. Drives the role-scoped review-queue
// query. v0.5 limit: until task #60 adds operator-assignment links on
// actions, journeyman and apprentice see the same set (all 'work'-category
// actions). Once assignment exists, apprentice will narrow to their own
// and journeyman to "own + unassigned".
export function actionCategoriesVisibleToRole(role: OperatorRole): readonly ActionCategory[] {
  switch (role) {
    case 'owner':
    case 'read_only':
      // Owner and read_only are the only roles that see 'unclassified'
      // (an un-categorized / plugin-contributed action). read_only may
      // view but canDecideOnCategory still forbids it from deciding.
      return ['work', 'financial', 'policy', 'restricted_op', 'data_access', 'unclassified'];
    case 'journeyman':
      return ['work', 'data_access'];
    case 'apprentice':
      return ['work'];
    case 'bookkeeper':
      return ['financial', 'data_access'];
  }
}

// Whether a role may decide (approve/edit/reject) on actions in a given
// category. Read-only operators may see queues but never decide.
// Apprentices may decide on their own work actions but not on policy
// or financial. Bookkeepers decide on financial only. Owners decide on
// everything.
export function canDecideOnCategory(role: OperatorRole, category: ActionCategory): boolean {
  if (role === 'read_only') return false;
  if (category === 'data_access') return canGrantAnyDataAccess(role);
  const visible = actionCategoriesVisibleToRole(role);
  return visible.includes(category);
}

export function requestedDataScopeFromPayload(
  payload: Readonly<Record<string, unknown>>,
): DataScope | null {
  return parseDataScope(payload.requestedScope ?? payload.requested_scope);
}

export function canViewActionForRole(
  role: OperatorRole,
  actionType: string,
  payload: Readonly<Record<string, unknown>>,
): boolean {
  if (actionType === 'access_request') {
    if (role === 'read_only') return true;
    const scope = requestedDataScopeFromPayload(payload);
    return scope ? canGrantDataAccess(role, scope) : role === 'owner';
  }
  return actionCategoriesVisibleToRole(role).includes(actionCategoryFor(actionType));
}

export function canDecideOnAction(
  role: OperatorRole,
  actionType: string,
  payload: Readonly<Record<string, unknown>>,
): boolean {
  if (role === 'read_only') return false;
  if (actionType === 'access_request') {
    const scope = requestedDataScopeFromPayload(payload);
    return scope ? canGrantDataAccess(role, scope) : role === 'owner';
  }
  return canDecideOnCategory(role, actionCategoryFor(actionType));
}
