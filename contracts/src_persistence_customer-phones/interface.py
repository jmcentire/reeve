# === Customer Phone Persistence (src_persistence_customer-phones) v1 ===
#  Dependencies: ../domain/types, ./customers, ./tenant-context
# Manages customer phone number associations for SMS/voice channels. Handles phone number normalization to E.164 format, phone-to-customer deduplication, TCPA consent tracking, and find-or-create operations for inbound calls/SMS. Phones are stored in E.164 format with DB-level shape constraints. Supports idempotent phone attachment and consent state management.

# Module invariants:
#   - Phones are stored in E.164 format (+[1-9][0-9]{1,14}) enforced by DB CHECK constraint
#   - Each (tenant_id, phone_e164) pair is unique - one phone belongs to at most one customer per tenant
#   - Phone normalization only supports US/Canada (NANP) with +1 country code in v0
#   - Default consent state for new phones is 'unknown'
#   - attachPhoneToCustomer is idempotent - never re-points existing phone to different customer
#   - consent_recorded_at is always updated on recordPhoneConsent, even for duplicate state changes

class CustomerPhone:
    """A phone number attached to a customer"""
    id: string                               # required, Unique identifier for the customer phone record
    customerId: CustomerId                   # required, ID of the associated customer
    phoneE164: string                        # required, Phone number in E.164 format (e.g., +15551234567)

class Row:
    """Database row shape for customer_phones table"""
    id: string                               # required
    customer_id: string                      # required
    phone_e164: string                       # required

class FindOrCreateByPhoneResult:
    """Result of finding or creating a customer by phone number"""
    customerId: CustomerId                   # required, ID of the found or created customer
    customer: Customer                       # required, Full customer object
    created: boolean                         # required, True if customer was newly created, false if existing

class CustomerRow:
    """Database row shape for customers table"""
    id: string                               # required
    tenant_id: string                        # required
    display_name: string | null              # required
    notes: string | null                     # required
    status: string                           # required, One of: active, archived, merged
    merged_into_id: string | null            # required
    created_at: Date                         # required
    updated_at: Date                         # required

class ConsentState(Enum):
    """SMS consent state for TCPA compliance. Unknown is default for newly-attached phones."""
    granted = "granted"
    revoked = "revoked"
    unknown = "unknown"

class PhoneConsent:
    """SMS consent information for a customer phone number"""
    phoneE164: string                        # required, Phone number in E.164 format
    consentState: ConsentState               # required
    consentSource: string | null             # required, Free-form source description (e.g., inbound_message, explicit_optin, stop_keyword, operator_recorded)
    consentRecordedAt: Date | null           # required, Timestamp when consent was last recorded

class ConsentRow:
    """Database row shape for customer_phones consent fields"""
    phone_e164: string                       # required
    consent_state: ConsentState              # required
    consent_source: string | null            # required
    consent_recorded_at: Date | null         # required

class RecordConsentArgs:
    """Arguments for recording phone consent state change"""
    phoneE164: string                        # required, Phone number in E.164 format
    state: ConsentState                      # required, New consent state to record
    source: string                           # required, Free-form source description for audit trail

def normalizePhoneE164(
    input: string,
    defaultCountry: string = US,
) -> string | null:
    """
    Normalize a phone string into E.164 format. Liberal in input (accepts various formats like '(555) 555-0100', '+1 555-555-0100'), strict in output (only +[1-9][0-9]{1,14}). Currently only handles US/Canada (NANP) with +1 country code.

    Postconditions:
      - Returns null if input is empty after trimming
      - Returns input verbatim if already in E.164 format matching /^\+([1-9][0-9]{1,14})$/
      - Returns null if defaultCountry is not 'US' or 'CA'
      - Returns +{11 digits} if stripped input is 11 digits starting with '1'
      - Returns +1{10 digits} if stripped input is exactly 10 digits
      - Returns null for all other cases

    Side effects: none
    Idempotent: yes
    """
    ...

async def findCustomerByPhone(
    tenantId: TenantId,
    phoneE164: string,
) -> Promise<CustomerPhone | null>:
    """
    Find a customer phone record by E.164 phone number within a tenant. Returns null if not found.

    Postconditions:
      - Returns CustomerPhone with id, customerId, phoneE164 if found
      - Returns null if no matching phone record exists
      - Query is limited to single result (LIMIT 1)

    Side effects: Queries customer_phones table
    Idempotent: yes
    """
    ...

async def attachPhoneToCustomer(
    tenantId: TenantId,
    customerId: CustomerId,
    phoneE164: string,
) -> Promise<CustomerPhone>:
    """
    Attach a phone to a customer. Idempotent on (tenant, phone) pair - if phone already exists for ANY customer, returns existing row unchanged and never re-points to different customer. Uses INSERT ... ON CONFLICT to ensure uniqueness.

    Postconditions:
      - Returns CustomerPhone with id, customerId, phoneE164
      - Phone is associated with exactly one customer in the tenant
      - On conflict, existing customer_id is preserved (not updated)

    Errors:
      - NoRowReturned (Error): Database query returns no row
          message: attachPhoneToCustomer returned no row

    Side effects: Inserts into customer_phones table if new, or returns existing row on conflict
    Idempotent: yes
    """
    ...

async def findOrCreateCustomerByPhone(
    tenantId: TenantId,
    phoneE164: string,
    displayNameHint: string | null = null,
    notesHint: string | null = null,
) -> Promise<FindOrCreateByPhoneResult>:
    """
    Find-or-create the canonical customer for a phone number. Mirrors findOrCreateCustomerByEmail pattern. displayNameHint and notesHint only apply when creating a fresh customer, never overwrite existing.

    Postconditions:
      - Returns existing customer if phone already associated (created=false)
      - Creates new customer with phone attachment if not found (created=true)
      - displayNameHint defaults to phoneE164 if null when creating
      - notesHint is used as-is when creating (can be null)

    Side effects: Calls findCustomerByPhone, May call loadCustomer if existing found, May call createCustomer if not found, May call attachPhoneToCustomer if newly created
    Idempotent: no
    """
    ...

async def loadCustomer(
    tenantId: TenantId,
    id: CustomerId,
) -> Promise<Customer>:
    """
    Internal function to load a full Customer object by ID within a tenant. Throws if customer not found.

    Postconditions:
      - Returns Customer object with all fields from database row
      - mergedIntoId is converted from string to CustomerId or null

    Errors:
      - CustomerNotFound (Error): No customer found with given ID in tenant
          message: customer ${id} not found in tenant ${tenantId}

    Side effects: Queries customers table
    Idempotent: yes
    """
    ...

async def getPhoneConsent(
    tenantId: TenantId,
    phoneE164: string,
) -> Promise<PhoneConsent | null>:
    """
    Retrieve SMS consent state for a phone number (TCPA compliance). Returns null if phone not found.

    Postconditions:
      - Returns PhoneConsent with consent state, source, and timestamp if phone exists
      - Returns null if phone not found in customer_phones table
      - Query limited to single result (LIMIT 1)

    Side effects: Queries customer_phones table for consent fields
    Idempotent: yes
    """
    ...

async def recordPhoneConsent(
    tenantId: TenantId,
    args: RecordConsentArgs,
) -> Promise<PhoneConsent | null>:
    """
    Update consent state for an existing phone. Returns null if phone not on file (caller must attachPhoneToCustomer first). Always stamps consent_recorded_at to now() for audit trail, even when recording same state twice.

    Postconditions:
      - Updates consent_state, consent_source, and consent_recorded_at if phone exists
      - consent_recorded_at is set to current timestamp (now())
      - Returns updated PhoneConsent if phone exists
      - Returns null if phone not found (no rows affected)

    Side effects: Updates customer_phones table consent fields
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['CustomerPhone', 'Row', 'FindOrCreateByPhoneResult', 'CustomerRow', 'ConsentState', 'PhoneConsent', 'ConsentRow', 'RecordConsentArgs', 'normalizePhoneE164', 'findCustomerByPhone', 'attachPhoneToCustomer', 'Error', 'findOrCreateCustomerByPhone', 'loadCustomer', 'getPhoneConsent', 'recordPhoneConsent']
