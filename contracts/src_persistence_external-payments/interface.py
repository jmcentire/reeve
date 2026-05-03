# === External Payments Persistence (src_persistence_external-payments) v1 ===
#  Dependencies: ../domain/types, ./tenant-context
# Bitemporal persistence layer for external payment records. Maintains versioned history of payment state changes via valid_from/valid_until temporal columns. Material-diff logic prevents audit noise from idempotent re-imports. Tenant-scoped via RLS. Supports upsert (insert/version/no-op), retrieval by external ID, version history listing, customer-scoped queries, and backfill of customer links.

# Module invariants:
#   - All payment rows are tenant-scoped via RLS enforced by withTenant
#   - Only one current version (valid_until IS NULL) exists per (tenant_id, external_vendor, external_id)
#   - Material-diff comparison excludes customer_id to allow backfill without triggering new versions
#   - Bitemporal versioning: new versions close prior version by setting valid_until=now()
#   - Idempotent re-imports of unchanged payments return action='unchanged' without creating new versions

ExternalPaymentId = primitive  # Branded string type for external payment IDs. Constructed via externalPaymentId helper to ensure type safety.

class PaymentStatus(Enum):
    """Enumeration of possible payment states from external vendors."""
    succeeded = "succeeded"
    pending = "pending"
    failed = "failed"
    refunded = "refunded"
    partially_refunded = "partially_refunded"
    canceled = "canceled"
    unknown = "unknown"

class ExternalPayment:
    """Domain model for an external payment record. Includes bitemporal validity window (validFrom, validUntil) and both external vendor data and internal reeve mappings (customerId)."""
    id: ExternalPaymentId                    # required
    tenantId: TenantId                       # required
    externalVendor: string                   # required, Vendor identifier (e.g., 'stripe')
    externalId: string                       # required, Vendor-native payment ID
    customerId: CustomerId = None            # optional, Reeve internal customer link; nullable for payments imported before customer
    externalCustomerId: string = None        # optional, Vendor-native customer ID
    amountCents: number                      # required
    currency: string                         # required
    status: PaymentStatus                    # required
    description: string = None               # optional
    occurredAt: Date                         # required, When the payment event occurred at the vendor
    refundedAmountCents: number              # required
    validFrom: Date                          # required, Bitemporal: when this version became current
    validUntil: Date = None                  # optional, Bitemporal: when this version was closed; null for current version

class Row:
    """Internal DB row shape; snake_case fields, numeric fields as strings from Postgres. Not exported."""
    id: string                               # required
    tenant_id: string                        # required
    external_vendor: string                  # required
    external_id: string                      # required
    customer_id: string = None               # optional
    external_customer_id: string = None      # optional
    amount_cents: string                     # required, Numeric as text from Postgres
    currency: string                         # required
    status: PaymentStatus                    # required
    description: string = None               # optional
    occurred_at: Date                        # required
    refunded_amount_cents: string            # required, Numeric as text from Postgres
    valid_from: Date                         # required
    valid_until: Date = None                 # optional

class UpsertPaymentArgs:
    """Input arguments for upserting an external payment. Excludes id and validity window, which are managed by the persistence layer."""
    externalVendor: string                   # required
    externalId: string                       # required
    customerId: CustomerId = None            # optional
    externalCustomerId: string = None        # optional
    amountCents: number                      # required
    currency: string                         # required
    status: PaymentStatus                    # required
    description: string = None               # optional
    occurredAt: Date                         # required
    refundedAmountCents: number              # required
    raw: Record<string, unknown>             # required, Vendor JSON payload for audit trail

class UpsertPaymentResult:
    """Result of upsert operation, indicating what action was taken."""
    payment: ExternalPayment                 # required
    action: string                           # required, One of 'inserted', 'unchanged', 'versioned'

class ListPaymentsOptions:
    """Options for listing payments; controls whether to return only current versions or full history."""
    version: string = None                   # optional, Either 'current' or 'all'; defaults to 'current'

def externalPaymentId(
    s: string,
) -> ExternalPaymentId:
    """
    Type-safe constructor for ExternalPaymentId. Casts a string to the branded type.

    Postconditions:
      - Returns the input string cast to ExternalPaymentId

    Side effects: none
    Idempotent: yes
    """
    ...

def rowToPayment(
    row: Row,
) -> ExternalPayment:
    """
    Converts a database Row to the ExternalPayment domain model. Parses numeric string fields to integers, applies type branding, handles nullable customer_id.

    Preconditions:
      - row.amount_cents is parseable as base-10 integer
      - row.refunded_amount_cents is parseable as base-10 integer

    Postconditions:
      - Returned payment.id is branded ExternalPaymentId
      - Returned payment.tenantId is branded TenantId
      - Returned payment.customerId is null if row.customer_id is null, otherwise branded CustomerId
      - Numeric fields are converted from string to number

    Errors:
      - parse_error (NaN or parsing exception from Number.parseInt): row.amount_cents or row.refunded_amount_cents is not a valid integer

    Side effects: none
    Idempotent: yes
    """
    ...

def paymentMaterialDiff(
    current: Row & { raw: unknown },
    incoming: UpsertPaymentArgs,
) -> boolean:
    """
    Compares current row to incoming args to detect material changes. Excludes customer_id (reeve-internal) from comparison. Returns true if any vendor-sourced field differs.

    Preconditions:
      - current.amount_cents is parseable as base-10 integer
      - current.refunded_amount_cents is parseable as base-10 integer

    Postconditions:
      - Returns true if any of: externalCustomerId, amountCents, currency, status, description, occurredAt, refundedAmountCents, or raw differs
      - Returns false if all compared fields match

    Side effects: none
    Idempotent: yes
    """
    ...

async def upsertExternalPayment(
    tenantId: TenantId,
    args: UpsertPaymentArgs,
) -> Promise<UpsertPaymentResult>:
    """
    Versioned upsert for external payment. Opens transaction, checks for current version by (externalVendor, externalId), performs material-diff check. If unchanged, commits no-op. If changed or new, closes current version (if exists) and inserts new version. Three outcomes: 'inserted' (new), 'unchanged' (no-op), 'versioned' (updated).

    Preconditions:
      - tenantId is valid and tenant context can be established via withTenant

    Postconditions:
      - Transaction committed on success
      - If no current row exists, inserts new row with action='inserted'
      - If current row exists and matches materially, returns action='unchanged' without new insert
      - If current row exists and differs, closes it (sets valid_until=now()) and inserts new version with action='versioned'
      - Returned payment has all fields populated from DB RETURNING clause

    Errors:
      - transaction_error (Error (re-thrown after ROLLBACK)): Any query fails during transaction
      - no_row_returned (Error('upsertExternalPayment returned no row')): INSERT returns no row
      - tenant_context_error (Error from withTenant): withTenant fails to establish tenant context

    Side effects: Begins and commits/rolls back database transaction, May UPDATE external_payments to close current version, May INSERT new version into external_payments
    Idempotent: no
    """
    ...

async def getExternalPaymentByExternalId(
    tenantId: TenantId,
    externalVendor: string,
    externalId: string,
) -> Promise<ExternalPayment | null>:
    """
    Retrieves the current version of a payment by (externalVendor, externalId). Returns null if not found or if all versions are closed.

    Preconditions:
      - tenantId is valid and tenant context can be established via withTenant

    Postconditions:
      - Returns ExternalPayment if a current version (valid_until IS NULL) exists
      - Returns null if no current version found

    Errors:
      - query_error (Error from client.query): Database query fails
      - tenant_context_error (Error from withTenant): withTenant fails to establish tenant context

    Side effects: none
    Idempotent: yes
    """
    ...

async def listPaymentVersions(
    tenantId: TenantId,
    externalVendor: string,
    externalId: string,
) -> Promise<readonly ExternalPayment[]>:
    """
    Retrieves all historical versions of a payment by (externalVendor, externalId), ordered by valid_from ascending. Returns full bitemporal audit trail.

    Preconditions:
      - tenantId is valid and tenant context can be established via withTenant

    Postconditions:
      - Returns array of all versions (both current and closed) for the payment
      - Array is ordered by valid_from ASC
      - Empty array if payment never existed

    Errors:
      - query_error (Error from client.query): Database query fails
      - tenant_context_error (Error from withTenant): withTenant fails to establish tenant context

    Side effects: none
    Idempotent: yes
    """
    ...

async def listPaymentsForCustomer(
    tenantId: TenantId,
    customerId: CustomerId,
    options: ListPaymentsOptions = {},
) -> Promise<readonly ExternalPayment[]>:
    """
    Lists payments for a given customerId. Defaults to current versions only; can request all historical versions via options.version='all'. Results ordered by occurredAt DESC, then validFrom DESC.

    Preconditions:
      - tenantId is valid and tenant context can be established via withTenant

    Postconditions:
      - Returns array of payments for customerId
      - If options.version is 'current' or omitted, only returns rows where valid_until IS NULL
      - If options.version is 'all', returns all versions
      - Results ordered by occurred_at DESC, valid_from DESC

    Errors:
      - query_error (Error from client.query): Database query fails
      - tenant_context_error (Error from withTenant): withTenant fails to establish tenant context

    Side effects: none
    Idempotent: yes
    """
    ...

async def backfillPaymentCustomerLinks(
    tenantId: TenantId,
    externalVendor: string,
    externalCustomerId: string,
    customerId: CustomerId,
) -> Promise<number>:
    """
    Updates customer_id on currently-valid payment rows that match (externalVendor, externalCustomerId) and have customer_id=NULL. Used to link payments imported before customer records. Returns count of updated rows. Closed versions remain unchanged.

    Preconditions:
      - tenantId is valid and tenant context can be established via withTenant

    Postconditions:
      - All currently-valid payments (valid_until IS NULL) with matching externalVendor and externalCustomerId and customer_id=NULL have customer_id set to the provided customerId
      - Returns count of updated rows
      - Closed versions (valid_until IS NOT NULL) are not modified

    Errors:
      - query_error (Error from client.query): Database query fails
      - tenant_context_error (Error from withTenant): withTenant fails to establish tenant context

    Side effects: UPDATEs external_payments rows to set customer_id
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['PaymentStatus', 'ExternalPayment', 'Row', 'UpsertPaymentArgs', 'UpsertPaymentResult', 'ListPaymentsOptions', 'externalPaymentId', 'rowToPayment', 'paymentMaterialDiff', 'upsertExternalPayment', 'Error (re-thrown after ROLLBACK)', "Error('upsertExternalPayment returned no row')", 'Error from withTenant', 'getExternalPaymentByExternalId', 'listPaymentVersions', 'listPaymentsForCustomer', 'backfillPaymentCustomerLinks']
