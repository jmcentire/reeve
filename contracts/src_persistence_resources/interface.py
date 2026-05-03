# === Persistence Resources (src_persistence_resources) v1 ===
#  Dependencies: ../domain/types, ./tenant-context
# Minimal CRUD operations for resources (people, vehicles, assets, etc.) being scheduled. Provides database persistence with tenant isolation for Sprint 1 integration tests. Full lifecycle features (operator linkage, multi-resource capacity rules) planned for Sprint 5+.

# Module invariants:
#   - All resources are tenant-scoped; tenantId is immutable after creation
#   - Resource kind must be one of the four allowed values: person, vehicle, asset, other
#   - Default kind is 'person' when not specified

class Resource:
    """A schedulable resource entity with tenant isolation"""
    id: string                               # required, Unique identifier for the resource
    tenantId: TenantId                       # required, Tenant identifier for multi-tenant isolation
    name: string                             # required, Human-readable name of the resource
    kind: ResourceKind                       # required, Type of resource being scheduled

class ResourceKind(Enum):
    """Categories of schedulable resources"""
    person = "person"
    vehicle = "vehicle"
    asset = "asset"
    other = "other"

class ResourceRow:
    """Database row representation of a resource with snake_case column names"""
    id: string                               # required, Database-generated resource ID
    tenant_id: string                        # required, Tenant identifier in database format
    name: string                             # required, Resource name
    kind: ResourceKind                       # required, Resource type

async def createResource(
    tenantId: TenantId,
    name: string,
    kind: ResourceKind = person,
) -> Promise<Resource>:
    """
    Creates a new resource in the database with tenant isolation. Inserts a row into the resources table and returns the created resource with database-generated ID.

    Preconditions:
      - tenantId must be a valid TenantId
      - name must be a non-empty string
      - kind must be one of: 'person', 'vehicle', 'asset', 'other'

    Postconditions:
      - A new row is inserted into the resources table
      - Returned Resource has a database-generated id
      - Returned Resource.tenantId matches input tenantId
      - Returned Resource.name matches input name
      - Returned Resource.kind matches input kind (or 'person' if not provided)

    Errors:
      - no_row_returned (Error): Database INSERT does not return a row (result.rows[0] is undefined/null)
          message: insert resource returned no row
      - database_error (DatabaseError): Database query fails (connection error, constraint violation, etc.)
      - tenant_context_error (Error): withTenant fails to establish tenant context

    Side effects: Inserts a row into the resources table, Acquires and releases a database connection via withTenant
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['Resource', 'ResourceKind', 'ResourceRow', 'createResource', 'Error', 'DatabaseError']
