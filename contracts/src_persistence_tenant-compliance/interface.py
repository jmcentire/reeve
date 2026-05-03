# === Tenant Compliance Persistence (src_persistence_tenant-compliance) v1 ===
#  Dependencies: ../domain/compliance, ../domain/types, ./tenant-context
# Per-tenant compliance component activation I/O layer. Records which compliance components are active, pending operator action, suspended, or deprecated for a given tenant. Provides CRUD operations for tenant_compliance_components table.

# Module invariants:
#   - COLUMNS constant defines the fixed projection for all queries: 'id, tenant_id, component_id, state, operator_config, activated_at, suspended_at, notes'
#   - All database operations are scoped by tenant via withTenant helper (enforces RLS/tenant isolation)
#   - activatedAt is set when state='active' and never overwritten once set
#   - suspendedAt is NULL except when state='suspended'
#   - operatorConfig defaults to {} if not provided
#   - Unique constraint on (tenant_id, component_id) enforced at database level

class TenantComplianceComponent:
    """Public interface for a tenant compliance component activation record"""
    id: string                               # required, Unique identifier for this activation record
    tenantId: TenantId                       # required, Tenant this component activation belongs to
    componentId: string                      # required, Identifier of the compliance component (references src/compliance/registry.ts)
    state: ComplianceComponentState          # required, Current state: active, pending_operator_action, suspended, or deprecated
    operatorConfig: Record<string, unknown>  # required, Operator-side configuration captured at activation time (e.g., license_number, jurisdiction)
    activatedAt: Date | null                 # required, Timestamp when component was activated (null if never activated)
    suspendedAt: Date | null                 # required, Timestamp when component was suspended (null if not suspended)
    notes: string | null                     # required, Operator notes, typically suspension reason

class Row:
    """Internal database row structure with snake_case column names"""
    id: string                               # required
    tenant_id: string                        # required
    component_id: string                     # required
    state: ComplianceComponentState          # required
    operator_config: Record<string, unknown> # required
    activated_at: Date | null                # required
    suspended_at: Date | null                # required
    notes: string | null                     # required

class ActivateComponentArgs:
    """Arguments for activating a compliance component for a tenant"""
    componentId: string                      # required, ID of the compliance component to activate
    operatorConfig: Record<string, unknown> = None # optional, Optional operator-side configuration (e.g., license_number, jurisdiction)
    initialState: ComplianceComponentState = None # optional, Initial state if pending_operator_action, defaults to 'active'

def rowToComponent(
    row: Row,
) -> TenantComplianceComponent:
    """
    Converts a database Row with snake_case fields to a TenantComplianceComponent with camelCase fields

    Preconditions:
      - row is a valid Row object with all required fields

    Postconditions:
      - Returns TenantComplianceComponent with all fields mapped from row
      - tenant_id cast to TenantId type
      - Field names converted from snake_case to camelCase

    Side effects: none
    Idempotent: no
    """
    ...

async def activateComponentForTenant(
    tenantId: TenantId,
    args: ActivateComponentArgs,
) -> Promise<TenantComplianceComponent>:
    """
    Idempotent activation of a compliance component for a tenant. Re-activating a component already in the requested state is a no-op; transitioning a suspended component back to active reuses the same row.

    Preconditions:
      - tenantId is valid
      - args.componentId references a valid compliance component
      - Database connection available via withTenant

    Postconditions:
      - Component is activated with state = args.initialState ?? 'active'
      - activatedAt is set to now() if state='active' and not already set
      - suspendedAt is reset to NULL
      - operatorConfig is persisted
      - Returns the activated TenantComplianceComponent record

    Errors:
      - NoRowReturned (Error): Database INSERT/UPDATE returns no rows (should never happen with RETURNING clause)
          message: activateComponentForTenant: no row returned
      - DatabaseError (DatabaseError): Database query fails (connection, constraint violation, etc.)

    Side effects: UPSERTS into tenant_compliance_components table, Sets activated_at timestamp if state='active', Clears suspended_at timestamp
    Idempotent: yes
    """
    ...

async def suspendComponentForTenant(
    tenantId: TenantId,
    componentId: string,
    reason: string,
) -> Promise<TenantComplianceComponent | null>:
    """
    Suspends a compliance component for a tenant, recording the suspension reason in notes

    Preconditions:
      - tenantId is valid
      - Database connection available via withTenant

    Postconditions:
      - If component exists: state='suspended', suspendedAt=now(), notes=reason
      - Returns the suspended component or null if not found

    Errors:
      - DatabaseError (DatabaseError): Database query fails

    Side effects: UPDATEs tenant_compliance_components row if exists, Sets suspended_at timestamp to now(), Writes reason to notes field
    Idempotent: no
    """
    ...

async def listActiveComponentsForTenant(
    tenantId: TenantId,
) -> Promise<readonly TenantComplianceComponent[]>:
    """
    Returns every component activation row for the tenant in active state. The outbound shipper consults this to know which compliance gates to enforce on each send.

    Preconditions:
      - tenantId is valid
      - Database connection available via withTenant

    Postconditions:
      - Returns array of TenantComplianceComponent with state='active'
      - Results ordered by component_id ascending
      - Empty array if no active components

    Errors:
      - DatabaseError (DatabaseError): Database query fails

    Side effects: none
    Idempotent: yes
    """
    ...

async def getComponentForTenant(
    tenantId: TenantId,
    componentId: string,
) -> Promise<TenantComplianceComponent | null>:
    """
    Fetches a single compliance component activation record by componentId for the given tenant

    Preconditions:
      - tenantId is valid
      - Database connection available via withTenant

    Postconditions:
      - Returns the component if found, null otherwise
      - Query scoped to tenant via withTenant context (NOTE: WHERE clause only filters component_id, relies on withTenant for tenant isolation)

    Errors:
      - DatabaseError (DatabaseError): Database query fails

    Side effects: none
    Idempotent: yes
    """
    ...

async def isComponentActive(
    tenantId: TenantId,
    componentId: string,
) -> Promise<boolean>:
    """
    Convenience function to check if a component is in 'active' state for a tenant

    Preconditions:
      - tenantId is valid
      - Database connection available via getComponentForTenant

    Postconditions:
      - Returns true if component exists and state='active'
      - Returns false if component not found or state!='active'

    Errors:
      - DatabaseError (DatabaseError): Database query fails in getComponentForTenant

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['TenantComplianceComponent', 'Row', 'ActivateComponentArgs', 'rowToComponent', 'activateComponentForTenant', 'Error', 'DatabaseError', 'suspendComponentForTenant', 'listActiveComponentsForTenant', 'getComponentForTenant', 'isComponentActive']
