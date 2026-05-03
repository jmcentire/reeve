# === Tenant Policies Persistence (src_persistence_tenant-policies) v1 ===
#  Dependencies: ../domain/types, ./actions, ./tenant-context
# Manages per-tenant conversational configuration policies. Stores operator-approved policies that the hypervisor consults on every agent action. Uses row-level security (RLS) with (tenant_id, key) as primary key and upsert semantics.

# Module invariants:
#   - Primary key is (tenant_id, key) - enforced by database
#   - All queries are tenant-scoped via RLS through withTenant
#   - set_at is always set to database now() on upsert
#   - Optional fields (setByActionId, notes) default to null
#   - Row-level security isolates tenant data

class TenantPolicy:
    """Domain model representing a tenant's policy configuration entry with audit trail"""
    tenantId: TenantId                       # required, The tenant this policy belongs to
    key: string                              # required, Unique policy key within the tenant
    value: Record<string, unknown>           # required, Policy configuration data as JSON object
    setByActionId: ActionId | null           # required, ID of the action that set this policy, if any
    setAt: Date                              # required, Timestamp when policy was last set
    notes: string | null                     # required, Optional notes about this policy

class Row:
    """Database row representation from tenant_policies table (snake_case fields)"""
    tenant_id: string                        # required
    key: string                              # required
    value: Record<string, unknown>           # required
    set_by_action_id: string | null          # required
    set_at: Date                             # required
    notes: string | null                     # required

class ApplyPolicyArgs:
    """Arguments for upserting a tenant policy"""
    key: string                              # required, Policy key to set
    value: Record<string, unknown>           # required, Policy configuration data
    setByActionId: ActionId | null = None    # optional, Optional action ID that triggered this policy change
    notes: string | null = None              # optional, Optional notes about this policy change

def rowToPolicy(
    row: Row,
) -> TenantPolicy:
    """
    Converts a database row (snake_case) to a TenantPolicy domain object (camelCase). Maps field names and casts tenant_id and set_by_action_id to branded types.

    Postconditions:
      - Returns TenantPolicy with tenantId cast from row.tenant_id
      - setByActionId is null if row.set_by_action_id is falsy, otherwise cast to ActionId
      - All other fields mapped directly from row

    Side effects: none
    Idempotent: yes
    """
    ...

async def applyTenantPolicy(
    tenantId: TenantId,
    args: ApplyPolicyArgs,
) -> Promise<TenantPolicy>:
    """
    Upserts a tenant policy. If key exists, replaces value and updates audit trail (set_by_action_id, set_at). Uses database ON CONFLICT to ensure atomicity. Always sets set_at to now().

    Preconditions:
      - tenantId must be valid
      - args.key must be non-empty string
      - args.value must be a valid JSON object

    Postconditions:
      - Policy with (tenantId, args.key) exists in database
      - Returned TenantPolicy.value equals args.value
      - Returned TenantPolicy.setAt is the database timestamp at insertion/update
      - Returned TenantPolicy.setByActionId equals args.setByActionId ?? null
      - Returned TenantPolicy.notes equals args.notes ?? null

    Errors:
      - no_row_returned (Error): Database INSERT...RETURNING returns no rows
          message: applyTenantPolicy returned no row
      - database_error (Error): Database query fails (connection, constraint violation, etc.)
      - tenant_context_error (Error): withTenant fails to establish tenant context

    Side effects: Inserts or updates row in tenant_policies table, Updates set_at timestamp to current database time
    Idempotent: no
    """
    ...

async def listTenantPolicies(
    tenantId: TenantId,
) -> Promise<readonly TenantPolicy[]>:
    """
    Returns all policies for a tenant, ordered by key ascending. Uses tenant-scoped context via RLS.

    Preconditions:
      - tenantId must be valid

    Postconditions:
      - Returns array of all TenantPolicy records for tenantId
      - Results ordered by key ASC
      - Returns empty array if tenant has no policies

    Errors:
      - database_error (Error): Database query fails
      - tenant_context_error (Error): withTenant fails to establish tenant context

    Side effects: none
    Idempotent: yes
    """
    ...

async def getTenantPolicy(
    tenantId: TenantId,
    key: string,
) -> Promise<TenantPolicy | null>:
    """
    Retrieves a single policy by tenant and key. Returns null if not found. Uses tenant-scoped context via RLS.

    Preconditions:
      - tenantId must be valid
      - key must be non-empty string

    Postconditions:
      - Returns TenantPolicy if (tenantId, key) exists
      - Returns null if policy not found
      - Returned policy.key equals input key
      - Returned policy.tenantId equals input tenantId

    Errors:
      - database_error (Error): Database query fails
      - tenant_context_error (Error): withTenant fails to establish tenant context

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['TenantPolicy', 'Row', 'ApplyPolicyArgs', 'rowToPolicy', 'applyTenantPolicy', 'Error', 'listTenantPolicies', 'getTenantPolicy']
