# === External Invoice Persistence (src_persistence_external-invoices) v1 ===
#  Dependencies: ../domain/types.js, ./tenant-context.js
# Manages persistence of external vendor invoices and line items with temporal versioning. Upserts invoices by (tenant_id, external_vendor, external_id), maintains header version history, and reconciles line items additively to track changes over time. Tenant-scoped via RLS; supports re-import idempotency and audit trails.

# Module invariants:
#   - All database access is tenant-scoped via withTenant and RLS
#   - Invoice headers uniquely identified by (tenant_id, external_vendor, external_id)
#   - Header versions chain via valid_from/valid_until timestamps
#   - Line versions are temporal: valid_until NULL indicates current version
#   - Upsert operations are transactional (BEGIN/COMMIT/ROLLBACK)
#   - Re-imports of unchanged invoices do not create new line versions (idempotent)
#   - Numeric amounts stored as cents (integer) in database, parsed on read
#   - Dates stored as strings or Date objects depending on field

ExternalInvoiceId = primitive  # Branded string type for external invoice identifiers

class InvoiceStatus(Enum):
    """Status of an external invoice"""
    paid = "paid"
    partial = "partial"
    unpaid = "unpaid"
    void = "void"
    unknown = "unknown"

class ExternalInvoice:
    """Domain model for an external vendor invoice"""
    id: ExternalInvoiceId                    # required
    tenantId: TenantId                       # required
    externalVendor: string                   # required
    externalId: string                       # required
    docNumber: string = None                 # optional
    customerId: CustomerId = None            # optional
    externalCustomerId: string = None        # optional
    txnDate: string = None                   # optional
    dueDate: string = None                   # optional
    totalCents: number                       # required
    balanceCents: number                     # required
    status: InvoiceStatus                    # required
    vendorUpdatedAt: Date = None             # optional

class ExternalInvoiceLine:
    """Domain model for an invoice line item"""
    id: string                               # required
    tenantId: TenantId                       # required
    invoiceId: ExternalInvoiceId             # required
    lineNumber: number                       # required
    externalItemId: string = None            # optional
    externalItemName: string = None          # optional
    description: string = None               # optional
    quantity: number = None                  # optional
    unitPriceCents: number = None            # optional
    amountCents: number                      # required
    serviceDate: string = None               # optional

class InvoiceRow:
    """Database row schema for external_invoices table"""
    id: string                               # required
    tenant_id: string                        # required
    external_vendor: string                  # required
    external_id: string                      # required
    doc_number: string = None                # optional
    customer_id: string = None               # optional
    external_customer_id: string = None      # optional
    txn_date: string = None                  # optional
    due_date: string = None                  # optional
    total_cents: string                      # required
    balance_cents: string                    # required
    status: InvoiceStatus                    # required
    vendor_updated_at: Date = None           # optional

class LineRow:
    """Database row schema for external_invoice_lines table"""
    id: string                               # required
    tenant_id: string                        # required
    invoice_id: string                       # required
    line_number: number                      # required
    external_item_id: string = None          # optional
    external_item_name: string = None        # optional
    description: string = None               # optional
    quantity: string = None                  # optional
    unit_price_cents: string = None          # optional
    amount_cents: string                     # required
    service_date: string = None              # optional

class UpsertInvoiceArgs:
    """Arguments for upserting an external invoice"""
    externalVendor: string                   # required
    externalId: string                       # required
    docNumber: string = None                 # optional
    customerId: CustomerId = None            # optional
    externalCustomerId: string = None        # optional
    txnDate: string = None                   # optional
    dueDate: string = None                   # optional
    totalCents: number                       # required
    balanceCents: number                     # required
    status: InvoiceStatus                    # required
    vendorUpdatedAt: Date = None             # optional
    raw: Record<string, unknown>             # required
    lines: UpsertInvoiceLineArgs[]           # required

class UpsertInvoiceLineArgs:
    """Arguments for a single invoice line in an upsert"""
    lineNumber: number                       # required
    externalItemId: string = None            # optional
    externalItemName: string = None          # optional
    description: string = None               # optional
    quantity: number = None                  # optional
    unitPriceCents: number = None            # optional
    amountCents: number                      # required
    serviceDate: string = None               # optional

class UpsertInvoiceResult:
    """Result of an invoice upsert operation"""
    invoice: ExternalInvoice                 # required
    action: string                           # required, Either 'inserted' or 'updated'
    lineCount: number                        # required

class ReconcileLinesArgs:
    """Internal arguments for line reconciliation"""
    client: PgClient                         # required
    tenantId: TenantId                       # required
    invoiceId: ExternalInvoiceId             # required
    incoming: UpsertInvoiceLineArgs[]        # required

class CurrentLineRow:
    """Currently valid line row from database"""
    id: string                               # required
    line_number: number                      # required
    external_item_id: string = None          # optional
    external_item_name: string = None        # optional
    description: string = None               # optional
    quantity: string = None                  # optional
    unit_price_cents: string = None          # optional
    amount_cents: string                     # required
    service_date: string = None              # optional

class ListLinesOptions:
    """Options for listing invoice lines"""
    version: string = None                   # optional, Either 'current' (default) or 'all'

class ExternalInvoiceHeaderVersion:
    """Historical snapshot of an invoice header"""
    id: string                               # required
    invoiceId: ExternalInvoiceId             # required
    tenantId: TenantId                       # required
    docNumber: string = None                 # optional
    customerId: CustomerId = None            # optional
    externalCustomerId: string = None        # optional
    txnDate: string = None                   # optional
    dueDate: string = None                   # optional
    totalCents: number                       # required
    balanceCents: number                     # required
    status: InvoiceStatus                    # required
    vendorUpdatedAt: Date = None             # optional
    validFrom: Date                          # required
    validUntil: Date                         # required

class HeaderVersionRow:
    """Database row for header version table"""
    id: string                               # required
    invoice_id: string                       # required
    tenant_id: string                        # required
    doc_number: string = None                # optional
    customer_id: string = None               # optional
    external_customer_id: string = None      # optional
    txn_date: string = None                  # optional
    due_date: string = None                  # optional
    total_cents: string                      # required
    balance_cents: string                    # required
    status: InvoiceStatus                    # required
    vendor_updated_at: Date = None           # optional
    valid_from: Date                         # required
    valid_until: Date                        # required

PgClient = primitive  # Type alias for pg.PoolClient — database connection from withTenant

def externalInvoiceId(
    s: string,
) -> ExternalInvoiceId:
    """
    Creates a branded ExternalInvoiceId from a string

    Postconditions:
      - Returns the input string cast to ExternalInvoiceId brand

    Side effects: none
    Idempotent: no
    """
    ...

def rowToInvoice(
    row: InvoiceRow,
) -> ExternalInvoice:
    """
    Converts a database InvoiceRow to domain ExternalInvoice model

    Preconditions:
      - row.total_cents and row.balance_cents must be parseable integers

    Postconditions:
      - Returns ExternalInvoice with parsed numeric fields

    Errors:
      - ParseError (NaN): If total_cents or balance_cents cannot be parsed as integers

    Side effects: none
    Idempotent: no
    """
    ...

def rowToLine(
    row: LineRow,
) -> ExternalInvoiceLine:
    """
    Converts a database LineRow to domain ExternalInvoiceLine model

    Preconditions:
      - row.amount_cents must be parseable integer

    Postconditions:
      - Returns ExternalInvoiceLine with parsed quantity and price fields

    Errors:
      - ParseError (NaN): If amount_cents cannot be parsed as integer

    Side effects: none
    Idempotent: no
    """
    ...

async def upsertExternalInvoice(
    tenantId: TenantId,
    args: UpsertInvoiceArgs,
) -> Promise<UpsertInvoiceResult>:
    """
    Upserts an external invoice with temporal versioning. Snapshots header changes to history table, reconciles lines additively with version tracking. Transaction-wrapped for atomicity.

    Preconditions:
      - tenantId must be valid
      - args.externalVendor and args.externalId identify the invoice uniquely within tenant
      - Database connection via withTenant must succeed

    Postconditions:
      - Invoice header is inserted or updated in external_invoices
      - If header changed materially, prior state is snapshot to external_invoice_header_versions
      - Lines are reconciled: missing lines closed, new/changed lines versioned
      - Returns invoice, action (inserted|updated), and current line count
      - Transaction committed on success, rolled back on failure

    Errors:
      - NoRowReturned (Error): If INSERT...RETURNING returns no row
          message: upsert external_invoices returned no row
      - DatabaseError (Error): If any query fails (connection, constraint violation, etc.)

    Side effects: Writes to external_invoices table (INSERT or UPDATE), May write to external_invoice_header_versions table, Writes to external_invoice_lines table (UPDATE valid_until, INSERT new versions)
    Idempotent: no
    """
    ...

def headerMaterialDiff(
    prior: InvoiceRow & { raw?: unknown },
    incoming: UpsertInvoiceArgs,
) -> boolean:
    """
    Determines if incoming invoice header differs materially from prior state. Excludes customer_id (local interpretation) from comparison.

    Postconditions:
      - Returns true if any vendor-sourced field changed, false otherwise

    Side effects: none
    Idempotent: no
    """
    ...

async def getExternalInvoiceByExternalId(
    tenantId: TenantId,
    externalVendor: string,
    externalId: string,
) -> Promise<ExternalInvoice | null>:
    """
    Retrieves a single external invoice by vendor and external ID

    Preconditions:
      - tenantId must be valid

    Postconditions:
      - Returns ExternalInvoice if found, null otherwise

    Errors:
      - DatabaseError (Error): If query fails

    Side effects: none
    Idempotent: no
    """
    ...

async def listInvoiceLines(
    tenantId: TenantId,
    invoiceId: ExternalInvoiceId,
    options: ListLinesOptions,
) -> Promise<readonly ExternalInvoiceLine[]>:
    """
    Lists invoice lines for a given invoice. Can return only current versions or all historical versions.

    Preconditions:
      - tenantId and invoiceId must be valid

    Postconditions:
      - Returns array of lines ordered by line_number ASC, valid_from ASC
      - If options.version is 'current' or omitted, returns only lines with valid_until IS NULL
      - If options.version is 'all', returns all line versions

    Errors:
      - DatabaseError (Error): If query fails

    Side effects: none
    Idempotent: no
    """
    ...

async def backfillInvoiceCustomerLinks(
    tenantId: TenantId,
    externalVendor: string,
    externalCustomerId: string,
    customerId: CustomerId,
) -> Promise<number>:
    """
    Updates customer_id on invoices that arrived before their customer was imported. Used by customer-import to clean up dangling references.

    Preconditions:
      - tenantId and customerId must be valid

    Postconditions:
      - Returns count of invoices updated with customer_id

    Errors:
      - DatabaseError (Error): If query fails

    Side effects: Updates external_invoices.customer_id for matching invoices with NULL customer_id
    Idempotent: no
    """
    ...

async def reconcileLinesAdditively(
    args: ReconcileLinesArgs,
) -> Promise<number>:
    """
    Internal function. Reconciles invoice lines additively: closes removed lines, inserts new lines, versions changed lines. Idempotent on identical re-imports.

    Preconditions:
      - args.client must be a valid PgClient within a transaction
      - args.invoiceId must exist in external_invoices

    Postconditions:
      - Lines no longer in incoming set are closed (valid_until set to now())
      - Lines matching existing are left unchanged
      - Lines differing from existing: old closed, new inserted
      - Returns count of currently-valid lines after reconciliation

    Errors:
      - DatabaseError (Error): If any query fails

    Side effects: Updates external_invoice_lines (sets valid_until), Inserts into external_invoice_lines
    Idempotent: no
    """
    ...

async def closeLineRow(
    client: PgClient,
    lineRowId: string,
) -> Promise<void>:
    """
    Internal helper. Sets valid_until to now() on a specific line row.

    Preconditions:
      - client must be valid PgClient
      - lineRowId must be a valid line ID

    Postconditions:
      - Line row with given ID has valid_until set to now()

    Errors:
      - DatabaseError (Error): If UPDATE fails

    Side effects: Updates external_invoice_lines
    Idempotent: yes
    """
    ...

async def insertLineRow(
    client: PgClient,
    tenantId: TenantId,
    invoiceId: ExternalInvoiceId,
    line: UpsertInvoiceLineArgs,
) -> Promise<void>:
    """
    Internal helper. Inserts a new line version into external_invoice_lines.

    Preconditions:
      - client must be valid PgClient
      - invoiceId must reference an existing invoice

    Postconditions:
      - New line row inserted with valid_from defaulting to now(), valid_until NULL

    Errors:
      - DatabaseError (Error): If INSERT fails

    Side effects: Inserts into external_invoice_lines
    Idempotent: no
    """
    ...

def rowMatchesIncoming(
    row: CurrentLineRow,
    incoming: UpsertInvoiceLineArgs,
) -> boolean:
    """
    Compares a current line row against incoming line args to detect material differences

    Postconditions:
      - Returns true if all relevant fields match, false otherwise

    Side effects: none
    Idempotent: no
    """
    ...

def parseQuantity(
    s: string | null,
) -> number | null:
    """
    Parses a string quantity to number, returning null if invalid or null input

    Postconditions:
      - Returns finite number or null

    Side effects: none
    Idempotent: no
    """
    ...

def parseInt2(
    s: string | null,
) -> number | null:
    """
    Parses a string integer to number, returning null if invalid or null input

    Postconditions:
      - Returns finite integer or null

    Side effects: none
    Idempotent: no
    """
    ...

def rowToHeaderVersion(
    row: HeaderVersionRow,
) -> ExternalInvoiceHeaderVersion:
    """
    Converts database HeaderVersionRow to domain ExternalInvoiceHeaderVersion

    Preconditions:
      - row.total_cents and balance_cents must be parseable integers

    Postconditions:
      - Returns domain model with parsed numeric fields

    Errors:
      - ParseError (NaN): If total_cents or balance_cents cannot be parsed

    Side effects: none
    Idempotent: no
    """
    ...

async def listInvoiceHeaderVersions(
    tenantId: TenantId,
    invoiceId: ExternalInvoiceId,
) -> Promise<readonly ExternalInvoiceHeaderVersion[]>:
    """
    Returns audit history of an invoice's header — all closed snapshots in chronological order. Current state lives on external_invoices; this returns superseded versions.

    Preconditions:
      - tenantId and invoiceId must be valid

    Postconditions:
      - Returns array of header versions ordered by valid_from ASC

    Errors:
      - DatabaseError (Error): If query fails

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['InvoiceStatus', 'ExternalInvoice', 'ExternalInvoiceLine', 'InvoiceRow', 'LineRow', 'UpsertInvoiceArgs', 'UpsertInvoiceLineArgs', 'UpsertInvoiceResult', 'ReconcileLinesArgs', 'CurrentLineRow', 'ListLinesOptions', 'ExternalInvoiceHeaderVersion', 'HeaderVersionRow', 'externalInvoiceId', 'rowToInvoice', 'NaN', 'rowToLine', 'upsertExternalInvoice', 'Error', 'headerMaterialDiff', 'getExternalInvoiceByExternalId', 'listInvoiceLines', 'backfillInvoiceCustomerLinks', 'reconcileLinesAdditively', 'closeLineRow', 'insertLineRow', 'rowMatchesIncoming', 'parseQuantity', 'parseInt2', 'rowToHeaderVersion', 'listInvoiceHeaderVersions']
