# === Operator Authority (src_domain_operator-authority) v1 ===
#  Dependencies: ./types.js
# Pure predicates over OperatorRole that determine authorization boundaries for operators. Provides role-based permission checks (policy changes, work actions, financial actions), visibility rules (customer messages, financials), review queue scoping, and action categorization. All functions are pure (no side effects, no DB) for cheap composition in web route handlers and review-queue projections.

# Module invariants:
#   - FINANCIAL_ACTION_TYPES = {'issue_refund', 'reply_to_dispute', 'send_payment_reminder', 'send_quote', 'propose_pricing_model'}
#   - POLICY_ACTION_TYPES = {'set_tenant_policy'}
#   - RESTRICTED_OP_ACTION_TYPES = {'close_account', 'export_data', 'grant_capability'}
#   - WORK_ACTION_ROLES = {'owner', 'journeyman', 'apprentice'}
#   - FINANCIAL_ACTION_ROLES = {'owner', 'bookkeeper'}
#   - All functions are pure: no side effects, no database access, no I/O
#   - Default action category is 'work' for unknown action types
#   - Only 'owner' role can propose policy changes
#   - 'read_only' role can never decide on any category

ActionCategory = 'work' | 'financial' | 'policy' | 'restricted_op'

ReviewQueueScope = Any

class OperatorRole(Enum):
    """Operator role type imported from domain types. Expected values: 'owner', 'journeyman', 'apprentice', 'bookkeeper', 'read_only'."""
    pass

def actionCategoryFor(
    actionType: string,
) -> ActionCategory:
    """
    Maps an action_type string to its ActionCategory. Unknown types fall back to 'work' — the default for agent-proposed work actions. Financial types: issue_refund, reply_to_dispute, send_payment_reminder, send_quote, propose_pricing_model. Policy types: set_tenant_policy. Restricted-op types: close_account, export_data, grant_capability.

    Postconditions:
      - Returns 'financial' if actionType is in FINANCIAL_ACTION_TYPES
      - Returns 'policy' if actionType is in POLICY_ACTION_TYPES
      - Returns 'restricted_op' if actionType is in RESTRICTED_OP_ACTION_TYPES
      - Returns 'work' for any other actionType (safe fallback)

    Side effects: none
    Idempotent: yes
    """
    ...

def canProposePolicyChanges(
    role: OperatorRole,
) -> boolean:
    """
    Determines if a role can propose policy changes (pricing rules, refund caps, hypervisor thresholds, plugin install/uninstall). Only owners can propose policy changes — they are the legal merchant of record per tenant.

    Postconditions:
      - Returns true if and only if role === 'owner'
      - Returns false for all other roles

    Side effects: none
    Idempotent: yes
    """
    ...

def canProposeWorkActions(
    role: OperatorRole,
) -> boolean:
    """
    Determines if a role can propose work-shaped actions (send messages, schedule jobs, create invoices). Bookkeepers handle money but not customer-facing work; read-only operators propose nothing.

    Postconditions:
      - Returns true if role is 'owner', 'journeyman', or 'apprentice'
      - Returns false for 'bookkeeper' and 'read_only'

    Side effects: none
    Idempotent: yes
    """
    ...

def canProposeFinancialActions(
    role: OperatorRole,
) -> boolean:
    """
    Determines if a role can propose financial actions (refunds, write-offs, payment reconciliation). Bookkeepers are financial-operations specialists.

    Postconditions:
      - Returns true if role is 'owner' or 'bookkeeper'
      - Returns false for all other roles

    Side effects: none
    Idempotent: yes
    """
    ...

def canSeeCustomerMessages(
    role: OperatorRole,
) -> boolean:
    """
    Determines if a role can see full-fidelity customer messages containing PII and trade context. Journeyman and apprentice need messages for their work; bookkeepers and read-only operators see redacted projections only.

    Postconditions:
      - Returns false if role is 'bookkeeper' or 'read_only'
      - Returns true for 'owner', 'journeyman', and 'apprentice'

    Side effects: none
    Idempotent: yes
    """
    ...

def canSeeFinancials(
    role: OperatorRole,
) -> boolean:
    """
    Determines if a role can see financial data. Owners, bookkeepers, and read-only operators (outside accountants, compliance reviewers) have access.

    Postconditions:
      - Returns true if role is 'owner', 'bookkeeper', or 'read_only'
      - Returns false for 'journeyman' and 'apprentice'

    Side effects: none
    Idempotent: yes
    """
    ...

def reviewQueueScopeFor(
    role: OperatorRole,
) -> ReviewQueueScope:
    """
    Returns the review-queue scope for a given role. Owners and read-only operators see everything; journeymen see operations-related items plus their own; apprentices see only their own; bookkeepers see only financial items.

    Postconditions:
      - Returns { kind: 'all' } for 'owner' and 'read_only'
      - Returns { kind: 'own_plus_operations' } for 'journeyman'
      - Returns { kind: 'own_only' } for 'apprentice'
      - Returns { kind: 'financial_only' } for 'bookkeeper'

    Side effects: none
    Idempotent: yes
    """
    ...

def actionCategoriesVisibleToRole(
    role: OperatorRole,
) -> readonly ActionCategory[]:
    """
    Returns the list of action categories visible to a given role. Drives role-scoped review-queue queries. v0.5 limitation: journeyman and apprentice see same set (all 'work'-category actions) until task #60 adds operator-assignment links.

    Postconditions:
      - Returns ['work', 'financial', 'policy', 'restricted_op'] for 'owner' and 'read_only'
      - Returns ['work'] for 'journeyman'
      - Returns ['work'] for 'apprentice'
      - Returns ['financial'] for 'bookkeeper'

    Side effects: none
    Idempotent: yes
    """
    ...

def canDecideOnCategory(
    role: OperatorRole,
    category: ActionCategory,
) -> boolean:
    """
    Determines whether a role may decide (approve/edit/reject) on actions in a given category. Read-only operators may see queues but never decide. Apprentices may decide on their own work actions. Bookkeepers decide on financial only. Owners decide on everything.

    Postconditions:
      - Returns false if role is 'read_only' regardless of category
      - Returns true if the category is in the list returned by actionCategoriesVisibleToRole(role)
      - Returns false if the category is not in the list returned by actionCategoriesVisibleToRole(role)

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ActionCategory', 'ReviewQueueScope', 'OperatorRole', 'actionCategoryFor', 'canProposePolicyChanges', 'canProposeWorkActions', 'canProposeFinancialActions', 'canSeeCustomerMessages', 'canSeeFinancials', 'reviewQueueScopeFor', 'actionCategoriesVisibleToRole', 'canDecideOnCategory']
