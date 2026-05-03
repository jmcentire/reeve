# === QuickBooks Online Importer Interface (src_adapters_imports_qbo-interface) v1 ===
#  Dependencies: ../../domain/types
# TypeScript interface definitions for the QuickBooks Online importer adapter. Tenant-scoped importer that uses stored Intuit OAuth tokens from the signet vault to fetch customers and invoices with pagination support. Resources covered: customers (7a) and invoices with line items (7b). Designed to grow via fetchX methods rather than class hierarchies.

# Module invariants:
#   - All amounts are stored in cents to avoid floating-point precision issues
#   - Date fields use YYYY-MM-DD string format
#   - Cursor values are opaque strings managed by the adapter implementation
#   - QBO pageSize constraint: 1-1000 customers per page
#   - Invoice line numbers are 1-indexed per QBO convention
#   - Raw payloads are trimmed to exclude large sub-arrays not used by importer
#   - All fields marked readonly to prevent mutation
#   - Tenant-scoped operations require valid OAuth tokens in signet vault

class QBOBillingAddress:
    """Billing address structure from QuickBooks Online customer records"""
    line1: string | null                     # required, Address line 1
    line2: string | null                     # required, Address line 2
    city: string | null                      # required, City
    stateRegion: string | null               # required, State or region
    postalCode: string | null                # required, Postal code
    country: string | null                   # required, Country

class QBOCustomer:
    """Customer record imported from QuickBooks Online with metadata and audit trail"""
    externalId: string                       # required, QBO Customer.Id
    displayName: string | null               # required, Customer display name
    companyName: string | null               # required, Company name
    emailAddress: string | null              # required, Primary email (QBO PrimaryEmailAddr.Address)
    phoneNumber: string | null               # required, Free-form phone string
    billingAddress: QBOBillingAddress | null # required, Billing address structure
    active: boolean                          # required, QBO Active flag
    notes: string | null                     # required, QBO Notes free-form
    metaUpdatedAt: Date | null               # required, Vendor's update timestamp; cursor-friendly for incremental imports
    raw: Readonly<Record<string, unknown>>   # required, Trimmed snapshot of the source payload for audit; we drop large sub-arrays the importer doesn't care about

class FetchQBOCustomersArgs:
    """Arguments for fetching customers from QuickBooks Online with pagination support"""
    tenantId: TenantId                       # required, Tenant identifier for scoped access
    pageSize: number = None                  # optional, range(1-1000), Soft cap on customers per page (QBO supports 1–1000)
    cursor: string | null = None             # optional, Resume cursor — opaque string round-tripped from a previous fetch. null on first call. The adapter uses it to drive QBO's pagination

class FetchQBOCustomersResult:
    """Paginated result of customer fetch operation"""
    customers: readonly QBOCustomer[]        # required, Array of customer records
    nextCursor: string | null                # required, Cursor for next page, null if no more pages
    hasMore: boolean                         # required, Whether more pages are available

class QBOInvoiceLine:
    """Individual line item within a QuickBooks Online invoice"""
    lineNumber: number                       # required, QBO Line.LineNum (1-indexed)
    externalItemId: string | null            # required, QBO ItemRef.value
    externalItemName: string | null          # required, QBO ItemRef.name (denormalized)
    description: string | null               # required, Line item description
    quantity: number | null                  # required, Quantity
    unitPriceCents: number | null            # required, Unit price in cents
    amountCents: number                      # required, Line total amount in cents
    serviceDate: string | null               # required, Service date in YYYY-MM-DD format

class QBOInvoiceStatus(Enum):
    """Invoice payment status derived from QBO Balance and TotalAmt fields"""
    paid = "paid"
    partial = "partial"
    unpaid = "unpaid"
    void = "void"
    unknown = "unknown"

class QBOInvoice:
    """Invoice record imported from QuickBooks Online with line items and payment status"""
    externalId: string                       # required, QBO Invoice.Id
    docNumber: string | null                 # required, Operator-visible invoice number
    externalCustomerId: string | null        # required, QBO CustomerRef.value
    txnDate: string | null                   # required, Transaction date in YYYY-MM-DD format
    dueDate: string | null                   # required, Due date in YYYY-MM-DD format
    totalCents: number                       # required, Total invoice amount in cents
    balanceCents: number                     # required, Outstanding balance in cents
    status: QBOInvoiceStatus                 # required, 'paid' if Balance == 0; 'partial' if 0 < Balance < TotalAmt; 'unpaid' if Balance == TotalAmt; 'void' if QBO flagged it; 'unknown' when neither field was decodable
    metaUpdatedAt: Date | null               # required, Vendor's update timestamp for incremental imports
    lines: readonly QBOInvoiceLine[]         # required, Invoice line items
    raw: Readonly<Record<string, unknown>>   # required, Trimmed snapshot of source payload for audit

class FetchQBOInvoicesArgs:
    """Arguments for fetching invoices from QuickBooks Online with pagination support"""
    tenantId: TenantId                       # required, Tenant identifier for scoped access
    pageSize: number = None                  # optional, Soft cap on invoices per page
    cursor: string | null = None             # optional, Resume cursor for pagination, null on first call

class FetchQBOInvoicesResult:
    """Paginated result of invoice fetch operation"""
    invoices: readonly QBOInvoice[]          # required, Array of invoice records with line items
    nextCursor: string | null                # required, Cursor for next page, null if no more pages
    hasMore: boolean                         # required, Whether more pages are available

class QBOImporter:
    """Interface for QuickBooks Online importer with tenant-scoped fetch operations"""
    pass

async def fetchCustomers(
    args: FetchQBOCustomersArgs,
) -> Promise<FetchQBOCustomersResult>:
    """
    Fetches customers from QuickBooks Online for a given tenant with pagination support. Uses tenant's stored Intuit OAuth tokens and realmId from signet vault. Returns customers with audit trail and supports cursor-based incremental imports.

    Preconditions:
      - args.tenantId must be valid
      - args.pageSize if provided must be between 1 and 1000 (QBO constraint)
      - args.cursor if provided must be a valid cursor from a previous fetch
      - Tenant must have valid OAuth tokens stored in signet vault

    Postconditions:
      - Returns array of customers with complete field mapping
      - nextCursor is null if hasMore is false
      - hasMore correctly indicates whether more pages exist
      - Each customer includes trimmed raw payload for audit
      - metaUpdatedAt is populated when available for cursor-friendly incremental imports

    Errors:
      - AuthenticationError (AuthenticationError): OAuth tokens invalid, expired, or missing for tenant
      - NetworkError (NetworkError): QuickBooks Online API unreachable or returns non-success status
      - InvalidCursorError (InvalidCursorError): Provided cursor is invalid or expired
      - ValidationError (ValidationError): pageSize outside 1-1000 range

    Side effects: Network call to QuickBooks Online API, Reads OAuth tokens from signet vault
    Idempotent: no
    """
    ...

async def fetchInvoices(
    args: FetchQBOInvoicesArgs,
) -> Promise<FetchQBOInvoicesResult>:
    """
    Fetches invoices with line items from QuickBooks Online for a given tenant with pagination support. Uses tenant's stored Intuit OAuth tokens and realmId from signet vault. Computes payment status from Balance and TotalAmt fields.

    Preconditions:
      - args.tenantId must be valid
      - args.cursor if provided must be a valid cursor from a previous fetch
      - Tenant must have valid OAuth tokens stored in signet vault

    Postconditions:
      - Returns array of invoices with nested line items
      - nextCursor is null if hasMore is false
      - hasMore correctly indicates whether more pages exist
      - status field correctly computed: 'paid' if Balance == 0; 'partial' if 0 < Balance < TotalAmt; 'unpaid' if Balance == TotalAmt; 'void' if QBO flagged; 'unknown' otherwise
      - Each invoice includes trimmed raw payload for audit
      - Line numbers are 1-indexed per QBO convention
      - Amounts are normalized to cents

    Errors:
      - AuthenticationError (AuthenticationError): OAuth tokens invalid, expired, or missing for tenant
      - NetworkError (NetworkError): QuickBooks Online API unreachable or returns non-success status
      - InvalidCursorError (InvalidCursorError): Provided cursor is invalid or expired

    Side effects: Network call to QuickBooks Online API, Reads OAuth tokens from signet vault
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['QBOBillingAddress', 'QBOCustomer', 'FetchQBOCustomersArgs', 'FetchQBOCustomersResult', 'QBOInvoiceLine', 'QBOInvoiceStatus', 'QBOInvoice', 'FetchQBOInvoicesArgs', 'FetchQBOInvoicesResult', 'QBOImporter', 'fetchCustomers', 'AuthenticationError', 'NetworkError', 'InvalidCursorError', 'ValidationError', 'fetchInvoices']
