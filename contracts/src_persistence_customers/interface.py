# === Customer Persistence Layer (src_persistence_customers) v1 ===
#  Dependencies: ../domain/types.js, ./tenant-context.js
# Minimal CRUD operations for customer entities with tenant isolation. Provides building blocks for creating, retrieving, and listing customers. Channel adapters in later sprints add deduplication logic on top of these primitives.

# Module invariants:
#   - All database operations are scoped to a single tenant via withTenant wrapper
#   - Customer IDs are UUIDs represented as branded CustomerId types
#   - Tenant IDs are UUIDs represented as branded TenantId types
#   - CustomerRow database schema matches the customers table structure
#   - Nullable fields (display_name, notes, merged_into_id) default to null when not provided

class CreateCustomerInput:
    """Input parameters for creating a new customer"""
    displayName: string | null = None        # optional, Optional display name for the customer
    notes: string | null = None              # optional, Optional notes about the customer

class CustomerRow:
    """Database row representation of a customer record"""
    id: string                               # required, Customer UUID as string
    tenant_id: string                        # required, Tenant UUID as string
    display_name: string | null              # required, Customer display name or null
    notes: string | null                     # required, Customer notes or null
    status: CustomerStatus                   # required, Current customer status enum value
    merged_into_id: string | null            # required, ID of customer this record was merged into, or null
    created_at: Date                         # required, Timestamp when customer was created
    updated_at: Date                         # required, Timestamp when customer was last updated

def rowToCustomer(
    row: CustomerRow,
) -> Customer:
    """
    Transforms a database CustomerRow into a domain Customer object. Applies type conversions for IDs and handles nullable merged_into_id field.

    Preconditions:
      - row must be a valid CustomerRow with all required fields

    Postconditions:
      - Returns Customer with id and tenantId converted to branded types
      - mergedIntoId is null if row.merged_into_id is null, otherwise converted to CustomerId
      - All other fields are copied directly from row

    Side effects: none
    Idempotent: yes
    """
    ...

async def createCustomer(
    tenantId: TenantId,
    input: CreateCustomerInput = {},
) -> Promise<Customer>:
    """
    Creates a new customer record in the database for the specified tenant. Inserts with optional displayName and notes, returning the full customer record with database-generated fields.

    Preconditions:
      - tenantId must be valid and exist in the system
      - Database connection must be available

    Postconditions:
      - A new customer row is inserted into the customers table
      - Returns Customer with database-generated id, timestamps, and default status
      - displayName defaults to null if not provided
      - notes defaults to null if not provided

    Errors:
      - InsertReturnedNoRow (Error): Database INSERT returns zero rows
          message: insert customer returned no row
      - DatabaseError (Error): Database query fails (connection, constraint violation, etc.)

    Side effects: Inserts row into customers table
    Idempotent: no
    """
    ...

async def getCustomerById(
    tenantId: TenantId,
    id: CustomerId,
) -> Promise<Customer | null>:
    """
    Retrieves a single customer by ID within the specified tenant context. Returns null if the customer does not exist.

    Preconditions:
      - tenantId must be valid
      - Database connection must be available

    Postconditions:
      - Returns Customer if found with matching id
      - Returns null if no customer with given id exists
      - Tenant isolation is enforced via withTenant context

    Errors:
      - DatabaseError (Error): Database query fails

    Side effects: none
    Idempotent: yes
    """
    ...

async def listCustomers(
    tenantId: TenantId,
) -> Promise<readonly Customer[]>:
    """
    Retrieves all customers for the specified tenant, ordered by creation date descending (newest first).

    Preconditions:
      - tenantId must be valid
      - Database connection must be available

    Postconditions:
      - Returns array of all customers for the tenant
      - Results are ordered by created_at DESC
      - Returns empty array if tenant has no customers
      - Tenant isolation is enforced via withTenant context

    Errors:
      - DatabaseError (Error): Database query fails

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['CreateCustomerInput', 'CustomerRow', 'rowToCustomer', 'createCustomer', 'Error', 'getCustomerById', 'listCustomers']
