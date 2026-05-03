# === Role Catalog (src_domain_role-catalog) v1 ===
#  Dependencies: ./operator-authority.js
# Declarative metadata registry for agent roles in reeve. Maintains a process-wide catalog of role definitions (tools, actions, constraints) used for operator-visible documentation, test introspection, and future plugin SDK support. Pure domain module with no vendor or job dependencies.

# Module invariants:
#   - roles Map is append-only after bootstrap (no removal, no overwrite)
#   - Each RoleId can appear at most once as a key in roles Map
#   - All RoleDefinition.id values in roles Map match their Map keys
#   - CatalogReviewClass values stay in lockstep with src/hypervisor/review-classes.ts
#   - CatalogActionSpec.category values mirror domain/operator-authority.ts:actionCategoryFor for same action type
#   - Module has no imports from vendor/, jobs/, or hypervisor/ to keep domain pure

CatalogReviewClass = 'routine' | 'standard' | 'sensitive' | 'restricted'

ConstraintEnforcement = 'db' | 'signet' | 'tenant_policy' | 'role_permission' | 'phase'

ActionDispatch = 'shipper' | 'on_decide'

RoleId = 'onboarder' | 'operator-facing' | 'receptionist' | 'scheduler' | 'logistics' | 'pricing' | 'collections' | 'summarizer'

class CatalogToolSpec:
    """Lightweight read-side tool descriptor. Mirrors AgentTool shape from agents/runtime.ts but redeclared to keep domain pure. Agent calls tool for lookup; no hypervisor gate, no write"""
    kind: 'read'                             # required, Fixed literal 'read' to distinguish from actions
    name: string                             # required, Tool name visible to agent
    description: string                      # required, Human-readable tool description for agent context
    inputSchema: Readonly<Record<string, unknown>> # required, JSON schema describing tool input parameters (opaque blob)

class CatalogActionSpec:
    """Write-side action descriptor. Agent proposes; hypervisor gates. Handler registered in jobs/outbound-action.ts executes after operator approval"""
    kind: 'action'                           # required, Fixed literal 'action' to distinguish from tools
    type: string                             # required, action_type string used in actions table, hypervisor classifier, and outbound-action.ts handler registry
    reviewClass: CatalogReviewClass          # required, Baseline review class. Per-payload escalation rules layer on top in hypervisor/classifier.ts
    category: ActionCategory                 # required, Category for role-scoped UI visibility. Mirrors domain/operator-authority.ts:actionCategoryFor value for same action type
    dispatch: ActionDispatch                 # required, Where side effect runs. Determines which registry catalog parity test consults
    name: string                             # required, Agent-facing tool name the LLM sees
    description: string                      # required, Agent-facing tool description the LLM sees
    inputSchema: Readonly<Record<string, unknown>> # required, JSON schema describing action input parameters (opaque blob)

class CatalogConstraintSpec:
    """Categorical operator policy constraint. Forbid-by-default; agent cannot override"""
    description: string                      # required, Human-readable constraint description
    enforcement: ConstraintEnforcement       # required, Layer where constraint is enforced
    key: string = None                       # optional, Optional rule key for tenant_policy / signet: 'no_sundays', 'pricing_min_amount', etc.

class RoleDefinition:
    """Complete role definition with tools, actions, and constraints. Registered via registerRole at module load time"""
    id: RoleId                               # required, Role identifier from RoleId union
    description: string                      # required, Operator-readable description surfaced in 'what can this role do?' UI views
    promptPath: string = None                # optional, Path (URL form, NodeNext-style) to role prompt. Optional — some roles compose at runtime, some have no LLM prompt
    tools: readonly CatalogToolSpec[]        # required, Read-side / safe-side tools the agent can call
    actions: readonly CatalogActionSpec[]    # required, Write-side actions the agent proposes and hypervisor gates
    constraints: readonly CatalogConstraintSpec[] # required, Categorical operator policy constraints the agent cannot override

def registerRole(
    def: RoleDefinition,
) -> void:
    """
    Registers a role definition in the process-wide catalog. Module-load registration; no runtime mutation after bootstrap. Throws if role ID already registered to prevent silent overwrites

    Preconditions:
      - def.id must not already be registered in roles Map

    Postconditions:
      - roles Map contains def keyed by def.id
      - def is retrievable via getRole(def.id)

    Errors:
      - duplicate_role_id (Error): roles.has(def.id) returns true
          message: role-catalog: role '${def.id}' already registered

    Side effects: Mutates global roles Map by adding def
    Idempotent: no
    """
    ...

def __test_clearRoleCatalog() -> void:
    """
    Clears all role definitions from the registry. Exported for tests that want to reset registry state between runs. Production code never calls this

    Postconditions:
      - roles Map is empty
      - listRoles() returns empty array
      - getRole(any_id) returns undefined for all ids

    Side effects: Mutates global roles Map by clearing all entries
    Idempotent: no
    """
    ...

def listRoles() -> readonly RoleDefinition[]:
    """
    Returns all registered role definitions sorted alphabetically by id. Non-mutating query; safe to call from any context

    Postconditions:
      - Returns array of all RoleDefinition values from roles Map
      - Returned array is sorted by id using localeCompare
      - Returned array is a snapshot; mutations do not affect registry

    Side effects: none
    Idempotent: no
    """
    ...

def getRole(
    id: RoleId,
) -> RoleDefinition | undefined:
    """
    Retrieves a single role definition by id. Returns undefined if id not registered. Non-mutating lookup; safe read-only access to registry

    Postconditions:
      - Returns RoleDefinition if roles.has(id) is true
      - Returns undefined if roles.has(id) is false
      - Returned value is the exact RoleDefinition stored at registration time

    Side effects: none
    Idempotent: no
    """
    ...

def listDeclaredActionTypes() -> readonly string[]:
    """
    Returns every unique action.type from all registered roles' actions. Used by integration tests to assert every declared action has a handler in outbound shipper registry. Returns sorted array of action type strings

    Postconditions:
      - Returns deduplicated set of action.type strings from all roles' actions arrays
      - Returned array is sorted alphabetically
      - Returned array contains no duplicates even if multiple roles declare same action type
      - Empty array if no roles registered or no roles have actions

    Side effects: none
    Idempotent: no
    """
    ...

def findRoleForAction(
    actionType: string,
) -> RoleDefinition | null:
    """
    Looks up which role declares a given action type. Useful for review-queue UI and debug introspection. Returns null when no registered role declares the action (forward-compat for plugin-contributed types). If multiple roles declare same type, returns first match in Map iteration order

    Postconditions:
      - Returns RoleDefinition if any role.actions contains an action with action.type === actionType
      - Returns null if no role declares the actionType
      - Returns first matching role in Map iteration order if multiple roles declare same actionType

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['CatalogReviewClass', 'ConstraintEnforcement', 'ActionDispatch', 'RoleId', 'CatalogToolSpec', 'CatalogActionSpec', 'CatalogConstraintSpec', 'RoleDefinition', 'registerRole', 'Error', '__test_clearRoleCatalog', 'listRoles', 'getRole', 'listDeclaredActionTypes', 'findRoleForAction']
