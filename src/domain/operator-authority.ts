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

export type ActionCategory = 'work' | 'financial' | 'policy' | 'restricted_op' | 'data_access';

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

// Maps an action_type to its category. Unknown types fall back to 'work'
// — the default category for agent-proposed work actions. Plugin-added
// action types should register their own category in a v1 plugin SDK;
// until then, the safe fallback is the most permissive category.
export function actionCategoryFor(actionType: string): ActionCategory {
  if (FINANCIAL_ACTION_TYPES.has(actionType)) return 'financial';
  if (POLICY_ACTION_TYPES.has(actionType)) return 'policy';
  if (DATA_ACCESS_ACTION_TYPES.has(actionType)) return 'data_access';
  if (RESTRICTED_OP_ACTION_TYPES.has(actionType)) return 'restricted_op';
  return 'work';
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
      return ['work', 'financial', 'policy', 'restricted_op', 'data_access'];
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
