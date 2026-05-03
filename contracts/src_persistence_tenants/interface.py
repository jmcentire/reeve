# === Tenant Persistence (src_persistence_tenants) v1 ===
#  Dependencies: ../domain/types.js, ./auth-pool.js, ./tenant-context.js
# Tenant lifecycle persistence operations. Provides system-mode tenant creation (privileged insert bypassing RLS), tenant-context queries (RLS-verified lookups), and tenant property updates (name, voice mode). Handles the bootstrapping problem of creating a tenant before its context exists via transient self-referential context.

# Module invariants:
#   - All tenant mutations (except creation) execute within tenant-context and are RLS-verified
#   - Tenant creation uses system-mode with transient self-referential context
#   - Default timezone is 'America/Chicago' for new tenants
#   - Default status is 'pending' for new tenants
#   - listAllActiveTenants bypasses RLS and should only be called by system jobs
#   - All database row mappings use rowToTenant for consistent domain object construction

class CreateTenantInput:
    """Input parameters for creating a new tenant"""
    name: string                             # required, Tenant name
    timezone: string = None                  # optional, Tenant timezone, defaults to 'America/Chicago' if not provided
    status: TenantStatus = None              # optional, Tenant status, defaults to 'pending' if not provided

class TenantRow:
    """Database row representation of a tenant record"""
    id: string                               # required, UUID tenant identifier
    name: string                             # required, Tenant name
    status: TenantStatus                     # required, Tenant status
    timezone: string                         # required, Tenant timezone
    voice_mode: VoiceMode                    # required, Voice answer mode setting
    created_at: Date                         # required, Timestamp when tenant was created
    updated_at: Date                         # required, Timestamp when tenant was last updated

def rowToTenant(
    row: TenantRow,
) -> Tenant:
    """
    Maps a database TenantRow to a domain Tenant object, converting snake_case fields to camelCase

    Postconditions:
      - Returns Tenant with id converted via toTenantId
      - voice_mode mapped to voiceMode
      - created_at mapped to createdAt
      - updated_at mapped to updatedAt

    Side effects: none
    Idempotent: no
    """
    ...

async def createTenant(
    input: CreateTenantInput,
) -> Promise<Tenant>:
    """
    System-mode privileged tenant creation. Generates UUID, sets transient tenant context to that UUID, inserts tenant row with defaults (status='pending', timezone='America/Chicago'), commits transaction. Used by signup flow.

    Preconditions:
      - Called within system-mode execution context (privileged)
      - Database connection available via withSystem

    Postconditions:
      - New tenant row inserted with generated UUID
      - Tenant status defaults to 'pending' if not provided
      - Tenant timezone defaults to 'America/Chicago' if not provided
      - Transaction committed on success
      - Returns fully populated Tenant domain object

    Errors:
      - uuid_generation_failed (Error): gen_random_uuid() returns no id or rows[0] is undefined
          message: failed to generate tenant id
      - insert_returned_no_row (Error): INSERT RETURNING produces no rows
          message: insert tenant returned no row
      - database_error (Error): Any database query fails during transaction
          message: Database error propagated from client.query, transaction rolled back

    Side effects: Executes database transaction (BEGIN/COMMIT/ROLLBACK), Inserts row into tenants table, Sets session config 'app.current_tenant_id' transiently
    Idempotent: no
    """
    ...

async def setTenantName(
    id: TenantId,
    name: string,
) -> Promise<Tenant>:
    """
    Renames an existing tenant. Used by onboarder agent to update placeholder name to business name during onboarding step 1. Executes within tenant context (RLS verified).

    Preconditions:
      - Tenant with id exists
      - Caller has tenant-context access to id

    Postconditions:
      - Tenant name updated to provided value
      - Returns updated Tenant object

    Errors:
      - tenant_not_found (Error): UPDATE returns no rows (tenant does not exist or RLS blocks access)
          message: tenant ${id} not found

    Side effects: Updates tenants table row
    Idempotent: no
    """
    ...

async def setTenantVoiceMode(
    id: TenantId,
    mode: VoiceMode,
) -> Promise<Tenant>:
    """
    Updates tenant's voice answer mode setting. Requires tenant-context (operator-initiated, not system job). Executes within tenant context (RLS verified).

    Preconditions:
      - Tenant with id exists
      - Caller has tenant-context access to id

    Postconditions:
      - Tenant voice_mode updated to provided value
      - Returns updated Tenant object

    Errors:
      - tenant_not_found (Error): UPDATE returns no rows (tenant does not exist or RLS blocks access)
          message: tenant ${id} not found

    Side effects: Updates tenants table row
    Idempotent: no
    """
    ...

async def getTenantById(
    id: TenantId,
) -> Promise<Tenant | null>:
    """
    Retrieves a single tenant by ID within tenant context. RLS-verified lookup; returns null if not found or access denied.

    Preconditions:
      - Caller has tenant-context for id

    Postconditions:
      - Returns Tenant object if found and accessible
      - Returns null if tenant not found or RLS blocks access

    Side effects: none
    Idempotent: no
    """
    ...

async def listAllActiveTenants() -> Promise<readonly Tenant[]>:
    """
    Privileged cross-tenant query returning all active tenants ordered by creation date. Bypasses RLS using auth pool. Intended for system jobs (scheduler cycles, morning summary) not application code.

    Preconditions:
      - Caller has privileged access (system job context)
      - Should only be called from src/jobs/ code paths

    Postconditions:
      - Returns all tenants with status='active'
      - Results ordered by created_at ASC
      - Returns empty array if no active tenants exist

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['CreateTenantInput', 'TenantRow', 'rowToTenant', 'createTenant', 'Error', 'setTenantName', 'setTenantVoiceMode', 'getTenantById', 'listAllActiveTenants']
