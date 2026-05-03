# === Operator Persistence (src_persistence_operators) v1 ===
#  Dependencies: ../domain/types.js, ./auth-pool.js, ./tenant-context.js
# Persistence layer for operator CRUD operations. Most operations require tenant context and use tenant-scoped connections with RLS; the email lookup for magic-link authentication uses a privileged auth pool to bypass RLS before tenant context is established.

# Module invariants:
#   - OPERATOR_COLUMNS defines the standard column set for all operator queries
#   - All non-privileged operations execute within tenant context via withTenant
#   - lookupOperatorByEmail is the only function that bypasses tenant context using auth pool
#   - createOperator defaults status to 'invited' and role to 'owner' via SQL COALESCE
#   - Active operator queries filter on status='active'
#   - lookupOperatorByEmail excludes operators with status='archived'

class OperatorRow:
    """Database row representation of an operator record"""
    id: string                               # required, Operator identifier
    tenant_id: string                        # required, Tenant identifier
    email: string                            # required, Operator email address
    display_name: string                     # required, Operator display name
    status: OperatorStatus                   # required, Current operator status
    role: OperatorRole                       # required, Operator role
    skill_profile: OperatorSkillProfile | null # required, Optional skill profile
    invited_by: string | null                # required, ID of inviting operator
    invited_at: Date | null                  # required, Invitation timestamp
    joined_at: Date | null                   # required, Join timestamp
    created_at: Date                         # required, Creation timestamp
    updated_at: Date                         # required, Last update timestamp

class CreateOperatorInput:
    """Input parameters for creating a new operator"""
    email: string                            # required, Operator email address
    displayName: string                      # required, Operator display name
    status: OperatorStatus = None            # optional, Operator status (defaults to 'invited')
    role: OperatorRole = None                # optional, Operator role (defaults to 'owner')
    skillProfile: OperatorSkillProfile | null = None # optional, Optional skill profile
    invitedBy: OperatorId | null = None      # optional, ID of inviting operator
    invitedAt: Date | null = None            # optional, Invitation timestamp
    joinedAt: Date | null = None             # optional, Join timestamp

def rowToOperator(
    row: OperatorRow,
) -> Operator:
    """
    Converts a database row representation to an Operator domain object

    Preconditions:
      - row must be a valid OperatorRow object

    Postconditions:
      - Returns an Operator domain object with all fields mapped from the row
      - id and tenant_id are converted using toOperatorId and toTenantId
      - invited_by is converted to OperatorId if present, null otherwise

    Side effects: none
    Idempotent: no
    """
    ...

async def createOperator(
    tenantId: TenantId,
    input: CreateOperatorInput,
) -> Promise<Operator>:
    """
    Creates a new operator record in the database within tenant context. Defaults status to 'invited' and role to 'owner' if not provided.

    Preconditions:
      - tenantId must be a valid TenantId
      - input.email must be a string
      - input.displayName must be a string

    Postconditions:
      - Returns a newly created Operator with all fields populated
      - Database row is inserted into operators table
      - status defaults to 'invited' if not provided
      - role defaults to 'owner' if not provided

    Errors:
      - NoRowReturned (Error): Database INSERT returns no row
          message: insert operator returned no row
      - DatabaseError (Error): Database query fails (e.g., constraint violation, connection error)

    Side effects: Inserts a row into the operators table
    Idempotent: no
    """
    ...

async def getOperatorById(
    tenantId: TenantId,
    id: OperatorId,
) -> Promise<Operator | null>:
    """
    Retrieves an operator by ID within tenant context. Returns null if not found.

    Preconditions:
      - tenantId must be a valid TenantId
      - id must be a valid OperatorId

    Postconditions:
      - Returns an Operator object if found
      - Returns null if no operator matches the ID
      - RLS ensures only operators from the specified tenant are accessible

    Errors:
      - DatabaseError (Error): Database query fails (e.g., connection error)

    Side effects: none
    Idempotent: no
    """
    ...

async def listActiveOperatorsForTenant(
    tenantId: TenantId,
) -> Promise<readonly Operator[]>:
    """
    Lists all active operators for a tenant ordered by creation date. Used by morning-summary cycle to address emails and append chat turns.

    Preconditions:
      - tenantId must be a valid TenantId

    Postconditions:
      - Returns a readonly array of Operator objects with status='active'
      - Results are ordered by created_at ascending
      - Returns empty array if no active operators exist

    Errors:
      - DatabaseError (Error): Database query fails (e.g., connection error)

    Side effects: none
    Idempotent: no
    """
    ...

async def listActiveOperatorsByRole(
    tenantId: TenantId,
    roles: readonly OperatorRole[],
) -> Promise<readonly Operator[]>:
    """
    Lists active operators for a tenant filtered by role. Drives role-scoped review-queue visibility and skill-job routing. Returns empty array immediately if roles array is empty.

    Preconditions:
      - tenantId must be a valid TenantId
      - roles must be an array of OperatorRole

    Postconditions:
      - Returns empty array if roles.length === 0
      - Returns a readonly array of Operator objects with status='active' and role in roles array
      - Results are ordered by created_at ascending
      - Returns empty array if no matching operators exist

    Errors:
      - DatabaseError (Error): Database query fails (e.g., connection error) when roles.length > 0

    Side effects: none
    Idempotent: no
    """
    ...

async def lookupOperatorByEmail(
    email: string,
) -> Promise<Operator | null>:
    """
    PRIVILEGED. Looks up an operator by email without tenant context using the auth pool. Used exclusively by magic-link auth flow. Excludes archived operators.

    Preconditions:
      - email must be a string

    Postconditions:
      - Returns an Operator object if found with matching email and status != 'archived'
      - Returns null if no matching operator exists
      - Bypasses RLS by using auth pool instead of tenant context

    Errors:
      - DatabaseError (Error): Database query fails (e.g., connection error)

    Side effects: Uses privileged auth pool connection
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['OperatorRow', 'CreateOperatorInput', 'rowToOperator', 'createOperator', 'Error', 'getOperatorById', 'listActiveOperatorsForTenant', 'listActiveOperatorsByRole', 'lookupOperatorByEmail']
