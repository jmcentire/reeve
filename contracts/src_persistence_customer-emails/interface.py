# === Customer Email Persistence (src_persistence_customer-emails) v1 ===
#  Dependencies: ../domain/types, ./customers, ./tenant-context
# Manages customer email associations with case-insensitive (citext) comparison. Emails are normalized to lowercase at insert. Used by dedup logic when inbound emails arrive — looks up customers by from-address. Provides find-or-create semantics to ensure single customer per email address within a tenant.

# Module invariants:
#   - All email addresses are normalized to lowercase before database storage
#   - Email comparisons use citext (case-insensitive text) type in PostgreSQL
#   - Within a tenant, each email address maps to exactly one customer (enforced by unique constraint on tenant_id, email)
#   - findOrCreateCustomerByEmail is the canonical cross-channel dedup path — other code should not create customers from external identifiers
#   - Display name and notes hints are only applied on customer creation, never on update (preserves operator curation)

class CustomerEmail:
    """A customer email association record"""
    id: string                               # required, Unique identifier for this email association
    customerId: CustomerId                   # required, The customer this email belongs to
    email: string                            # required, The email address (normalized to lowercase)

class Row:
    """Internal database row representation for customer_emails table"""
    id: string                               # required, Email association ID
    customer_id: string                      # required, Customer ID as stored in database
    email: string                            # required, Email address from database

class FindOrCreateByEmailResult:
    """Result of find-or-create operation indicating whether customer was found or newly created"""
    customerId: CustomerId                   # required, The customer ID (existing or newly created)
    customer: Customer                       # required, The full customer object
    created: boolean                         # required, True if a new customer was created, false if existing customer was found

class CustomerRow:
    """Internal database row representation for customers table"""
    id: string                               # required, Customer ID
    tenant_id: string                        # required, Tenant ID
    display_name: string | null = None       # optional, Customer display name
    notes: string | null = None              # optional, Customer notes
    status: CustomerStatus                   # required, Customer status (active, archived, or merged)
    merged_into_id: string | null = None     # optional, ID of customer this was merged into
    created_at: Date                         # required, Creation timestamp
    updated_at: Date                         # required, Last update timestamp

class CustomerStatus(Enum):
    """Customer status values"""
    active = "active"
    archived = "archived"
    merged = "merged"

async def findCustomerByEmail(
    tenantId: TenantId,
    email: string,
) -> CustomerEmail | null:
    """
    Looks up a customer by email address using case-insensitive comparison. Normalizes input email to lowercase before querying the database.

    Preconditions:
      - tenantId must be valid
      - email must be a non-empty string

    Postconditions:
      - Returns CustomerEmail if a matching email is found in the tenant
      - Returns null if no matching email exists
      - Email in result is as stored in database (lowercase normalized)

    Errors:
      - DatabaseError (Error): Database query fails or connection error

    Side effects: Database read from customer_emails table
    Idempotent: no
    """
    ...

async def attachEmailToCustomer(
    tenantId: TenantId,
    customerId: CustomerId,
    email: string,
) -> CustomerEmail:
    """
    Associates an email address with a customer. Uses INSERT ... ON CONFLICT to handle duplicate emails — if the email already exists for the tenant, returns the existing association without modification (idempotent behavior for existing emails).

    Preconditions:
      - tenantId must be valid
      - customerId must reference an existing customer
      - email must be a non-empty string

    Postconditions:
      - Returns CustomerEmail association
      - Email is normalized to lowercase in database
      - If email already exists for tenant, returns existing association (ON CONFLICT keeps existing customer_id)
      - Database contains customer_emails row for (tenant_id, email)

    Errors:
      - NoRowReturned (Error): Database INSERT returns no row (RETURNING clause produces empty result)
          message: attachEmailToCustomer returned no row
      - DatabaseError (Error): Database query fails or connection error

    Side effects: Writes to customer_emails table (INSERT or no-op on conflict)
    Idempotent: no
    """
    ...

async def findOrCreateCustomerByEmail(
    tenantId: TenantId,
    email: string,
    displayNameHint: string | null = null,
    notesHint: string | null = null,
) -> FindOrCreateByEmailResult:
    """
    Finds a customer by email address; if no match exists, creates a new customer with the supplied display name (or email itself when no display name provided) and attaches the email. This is the canonical cross-channel dedup path for creating customers from external identifiers. Hints (displayName, notes) are ONLY applied when creating a fresh customer — existing customers are returned unchanged to preserve operator curation.

    Preconditions:
      - tenantId must be valid
      - email must be a non-empty string

    Postconditions:
      - Returns FindOrCreateByEmailResult with customer and created flag
      - If customer exists for email: returns existing customer with created=false, hints ignored
      - If customer does not exist: creates new customer with displayName = displayNameHint ?? email.toLowerCase(), attaches email, returns with created=true
      - After successful return, email is associated with exactly one customer in the tenant

    Errors:
      - DatabaseError (Error): Database operations fail
      - CustomerLoadError (Error): Customer found by email but loadCustomer fails
      - CustomerCreationError (Error): createCustomer fails when creating new customer
      - AttachEmailError (Error): attachEmailToCustomer fails after customer creation

    Side effects: May create new customer (via createCustomer), May write to customer_emails table (via attachEmailToCustomer), Reads from customer_emails and customers tables
    Idempotent: no
    """
    ...

async def loadCustomer(
    tenantId: TenantId,
    id: CustomerId,
) -> Customer:
    """
    Internal function to load a full Customer object by ID within a tenant context. Queries the customers table and reconstructs the Customer domain object.

    Preconditions:
      - tenantId must be valid
      - id must reference an existing customer

    Postconditions:
      - Returns fully populated Customer object
      - Customer object matches database row
      - mergedIntoId is converted from string to CustomerId or null

    Errors:
      - CustomerNotFound (Error): No customer with given ID exists in tenant
          message: customer ${id} not found in tenant ${tenantId}
      - DatabaseError (Error): Database query fails or connection error

    Side effects: Reads from customers table
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['CustomerEmail', 'Row', 'FindOrCreateByEmailResult', 'CustomerRow', 'CustomerStatus', 'findCustomerByEmail', 'Error', 'attachEmailToCustomer', 'findOrCreateCustomerByEmail', 'loadCustomer']
