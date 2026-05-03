# === Action Persistence (src_persistence_actions) v1 ===
#  Dependencies: ../domain/operator-authority.js, ../domain/types.js, ../hypervisor/index.js, ./auth-pool.js, ./conversations.js, ./events.js, ./tenant-context.js
# Action persistence layer recording queued and dispositioned agent proposals. Every agent action flows through this module: created pending, decided by operator (approved/edited/rejected) or auto-shipped, then marked shipped or failed. Reads and writes are scoped per tenant via RLS. Emits domain events (action_proposed, action_decided, action_shipped_auto, action_shipped, action_failed) transactionally within the tenant context.

# Module invariants:
#   - ACTION_COLUMNS constant defines the SELECT projection used by all queries
#   - All mutations within tenant scope use withTenant transaction wrapper
#   - Every state transition emits a corresponding domain event (action_proposed, action_decided, action_shipped_auto, action_shipped, action_failed)
#   - disposition transitions are one-way: pending → (approved|edited|rejected|shipped_auto), approved/edited → shipped or failed
#   - decided_at is set when disposition leaves 'pending' state
#   - payloadFinal is only set when disposition is 'approved' or 'edited'
#   - listShippableActions is the only function that bypasses tenant RLS

ActionId = primitive  # Branded string type for action identifiers

ActionDisposition = pending | approved | edited | rejected | shipped_auto | failed

AgentRole = receptionist | scheduler | pricing | collections | summarizer | operator-facing

class Action:
    """Complete action record including proposal metadata, decision state, and lifecycle timestamps"""
    id: ActionId                             # required
    tenantId: TenantId                       # required
    proposedBy: AgentRole                    # required
    actionType: string                       # required
    reviewClass: ReviewClass                 # required
    confidence: number                       # required
    payload: Readonly<Record<string, unknown>> # required
    rationale: Readonly<Record<string, unknown>> # required
    disposition: ActionDisposition           # required
    payloadFinal: Readonly<Record<string, unknown>> | null # required
    operatorId: OperatorId | null            # required
    decidedAt: Date | null                   # required
    customerId: CustomerId | null            # required
    conversationId: ConversationId | null    # required
    correlationId: string | null             # required
    assignedOperatorId: OperatorId | null    # required, Operator earmarked to handle this work; NULL until routing or for non-assignable categories
    shippedAt: Date | null                   # required
    externalSendId: string | null            # required
    createdAt: Date                          # required
    updatedAt: Date                          # required

class Row:
    """Database row shape from actions table (snake_case fields)"""
    id: string                               # required
    tenant_id: string                        # required
    proposed_by: AgentRole                   # required
    action_type: string                      # required
    review_class: ReviewClass                # required
    confidence: number                       # required
    payload: Record<string, unknown>         # required
    rationale: Record<string, unknown>       # required
    disposition: ActionDisposition           # required
    payload_final: Record<string, unknown> | null # required
    operator_id: string | null               # required
    decided_at: Date | null                  # required
    customer_id: string | null               # required
    conversation_id: string | null           # required
    correlation_id: string | null            # required
    assigned_operator_id: string | null      # required
    shipped_at: Date | null                  # required
    external_send_id: string | null          # required
    created_at: Date                         # required
    updated_at: Date                         # required

class CreateActionArgs:
    """Arguments for creating a new action"""
    proposedBy: AgentRole                    # required
    actionType: string                       # required
    reviewClass: ReviewClass                 # required
    confidence: number                       # required
    payload: Readonly<Record<string, unknown>> # required
    rationale: Readonly<Record<string, unknown>> = {} # optional
    disposition: ActionDisposition = pending # optional
    customerId: CustomerId | null = null     # optional
    conversationId: ConversationId | null = null # optional
    correlationId: string | null = null      # optional
    assignedOperatorId: OperatorId | null = null # optional

class ListPendingActionsOptions:
    """Options for listing pending actions"""
    limit: number = 100                      # optional
    customerId: CustomerId = None            # optional

class DecideActionArgs:
    """Arguments for operator decision on a queued action"""
    disposition: 'approved' | 'edited' | 'rejected' # required
    operatorId: OperatorId                   # required
    payloadFinal: Readonly<Record<string, unknown>> | null = None # optional

def actionId(
    s: string,
) -> ActionId:
    """
    Casts a string to branded ActionId type

    Postconditions:
      - Returns the input string with ActionId brand

    Side effects: none
    Idempotent: no
    """
    ...

def rowToAction(
    row: Row,
) -> Action:
    """
    Transforms database row (snake_case) to domain Action object (camelCase). Applies branded types and handles nullable fields.

    Postconditions:
      - All snake_case fields mapped to camelCase
      - String IDs cast to branded types (ActionId, TenantId, OperatorId, CustomerId, ConversationId)
      - Null strings converted to null

    Side effects: none
    Idempotent: no
    """
    ...

async def createAction(
    tenantId: TenantId,
    args: CreateActionArgs,
) -> Promise<Action>:
    """
    Creates a new action record in the database within a tenant-scoped transaction and emits action_proposed event. Defaults disposition to 'pending' and rationale to empty object if not provided.

    Preconditions:
      - tenantId is valid
      - args.confidence is a number
      - args.payload is a valid JSON object

    Postconditions:
      - Action inserted into actions table with generated id and timestamps
      - action_proposed event emitted in same transaction
      - Returns full Action object with all fields populated

    Errors:
      - insert_failed (Error): INSERT returns no row
          message: insert action returned no row
      - event_emission_failed (Error): emitEventIn throws
          message: Transaction rolled back by withTenant

    Side effects: none
    Idempotent: no
    """
    ...

async def getActionById(
    tenantId: TenantId,
    id: ActionId,
) -> Promise<Action | null>:
    """
    Retrieves a single action by id within tenant scope. Returns null if not found.

    Preconditions:
      - tenantId is valid
      - id is valid ActionId

    Postconditions:
      - Returns Action if found in tenant scope
      - Returns null if not found

    Side effects: none
    Idempotent: no
    """
    ...

async def listPendingActions(
    tenantId: TenantId,
    options: ListPendingActionsOptions,
) -> Promise<readonly Action[]>:
    """
    Lists pending actions for a tenant, optionally filtered by customerId. Ordered by created_at ASC, limited to 100 by default.

    Preconditions:
      - tenantId is valid
      - options.limit defaults to 100 if not provided

    Postconditions:
      - Returns array of actions with disposition='pending'
      - If customerId provided, filters to that customer
      - Ordered by created_at ASC
      - Limited to options.limit rows

    Side effects: none
    Idempotent: no
    """
    ...

async def listPendingActionsForRole(
    tenantId: TenantId,
    role: OperatorRole,
    viewerOperatorId: OperatorId,
    options: ListPendingActionsOptions,
) -> Promise<readonly Action[]>:
    """
    Lists pending actions visible to a specific operator role, filtered by action category and assignment. Apprentices see only assigned actions; journeymen see assigned or unassigned; owner/read_only/bookkeeper see all. Filters in application layer after querying all pending actions.

    Preconditions:
      - tenantId is valid
      - role is valid OperatorRole
      - viewerOperatorId is valid

    Postconditions:
      - Returns subset of pending actions visible to role
      - Filters by actionCategoriesVisibleToRole(role)
      - Apprentice: only assignedOperatorId === viewerOperatorId
      - Journeyman: assignedOperatorId === null OR assignedOperatorId === viewerOperatorId
      - Other roles: no assignment filter

    Side effects: none
    Idempotent: no
    """
    ...

async def decideAction(
    tenantId: TenantId,
    id: ActionId,
    args: DecideActionArgs,
) -> Promise<Action>:
    """
    Records operator decision on a pending action. Updates disposition, operator_id, payload_final, and decided_at. Only succeeds if current disposition is 'pending'. Emits action_decided event.

    Preconditions:
      - tenantId is valid
      - id is valid ActionId
      - args.disposition is one of 'approved', 'edited', 'rejected'
      - Action exists and disposition is 'pending'

    Postconditions:
      - Action disposition updated to args.disposition
      - operator_id set to args.operatorId
      - payload_final set to args.payloadFinal or null
      - decided_at set to now()
      - action_decided event emitted

    Errors:
      - not_pending_or_not_found (Error): Action not found or disposition is not 'pending'
          message: decideAction: action {id} not pending or not found in tenant {tenantId}

    Side effects: none
    Idempotent: no
    """
    ...

async def markAutoShipped(
    tenantId: TenantId,
    id: ActionId,
) -> Promise<Action>:
    """
    Marks a pending action as 'shipped_auto' (hypervisor auto-ship path). Updates disposition and decided_at. Emits action_shipped_auto event.

    Preconditions:
      - tenantId is valid
      - id is valid ActionId
      - Action exists and disposition is 'pending'

    Postconditions:
      - Action disposition updated to 'shipped_auto'
      - decided_at set to now()
      - action_shipped_auto event emitted

    Errors:
      - not_pending_or_not_found (Error): Action not found or disposition is not 'pending'
          message: markAutoShipped: action {id} not pending or not found

    Side effects: none
    Idempotent: no
    """
    ...

async def markActionShipped(
    tenantId: TenantId,
    id: ActionId,
    externalSendId: string,
) -> Promise<Action>:
    """
    Marks an approved/edited action as shipped to vendor. Sets shipped_at and external_send_id. Disposition remains approved/edited. Emits action_shipped event.

    Preconditions:
      - tenantId is valid
      - id is valid ActionId
      - Action disposition is 'approved' or 'edited'
      - shipped_at is NULL (not already shipped)

    Postconditions:
      - shipped_at set to now()
      - external_send_id set to externalSendId
      - action_shipped event emitted

    Errors:
      - not_approved_edited_or_already_shipped (Error): Action not in approved/edited state or already shipped
          message: markActionShipped: action {id} not approved/edited or already shipped

    Side effects: none
    Idempotent: no
    """
    ...

async def markActionFailed(
    tenantId: TenantId,
    id: ActionId,
    reason: string,
) -> Promise<Action>:
    """
    Marks an approved/edited/shipped_auto action as 'failed' when underlying side effect (SMS send, etc.) errors. Merges failure metadata into rationale, sets decided_at if null. Emits action_failed event.

    Preconditions:
      - tenantId is valid
      - id is valid ActionId
      - Action disposition is 'approved', 'edited', or 'shipped_auto'

    Postconditions:
      - disposition updated to 'failed'
      - rationale merged with {failure_reason, failed_at}
      - decided_at set to now() if was null
      - action_failed event emitted

    Errors:
      - not_in_failable_state (Error): Action disposition is not approved/edited/shipped_auto
          message: markActionFailed: action {id} not in a failable state (must be approved/edited/shipped_auto)

    Side effects: none
    Idempotent: no
    """
    ...

async def listShippableActions(
    limit: number,
) -> Promise<readonly Action[]>:
    """
    Privileged cross-tenant query for actions approved/edited but not yet shipped. Bypasses RLS, uses auth pool directly. For outbound shipper job only.

    Preconditions:
      - limit defaults to 200

    Postconditions:
      - Returns actions where disposition in ('approved', 'edited') and shipped_at IS NULL
      - Ordered by created_at ASC
      - Limited to limit rows
      - Bypasses tenant RLS (cross-tenant query)

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ActionDisposition', 'AgentRole', 'Action', 'Row', 'CreateActionArgs', 'ListPendingActionsOptions', 'DecideActionArgs', 'actionId', 'rowToAction', 'createAction', 'Error', 'getActionById', 'listPendingActions', 'listPendingActionsForRole', 'decideAction', 'markAutoShipped', 'markActionShipped', 'markActionFailed', 'listShippableActions']
