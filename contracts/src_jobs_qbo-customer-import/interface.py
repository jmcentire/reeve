# === QBO Customer Import Job (src_jobs_qbo-customer-import) v1 ===
#  Dependencies: ../adapters/imports/qbo-interface, ../domain/types, ../observability/logger, ../persistence/customer-emails, ../persistence/customers, ../persistence/external-invoices, ../persistence/imported-records
# Imports customers from QuickBooks Online via adapter, maps each to a reeve customer (find-or-create by email), and records the mapping in imported_external_records for idempotency. Customers without email get a fresh reeve customer per QBO id. Two QBO customers sharing an email collapse to one reeve customer (first-seen wins). Notes are preserved on first ingest and not overwritten on re-import. Backfills invoice-customer links for invoices imported before their customer.

# Module invariants:
#   - DEFAULT_PAGE_LIMIT = 50
#   - Import source is always 'qbo'
#   - External type is always 'customer'
#   - Internal type is always 'customer'
#   - Email-based deduplication: same email → same reeve customer
#   - No email → always create new customer
#   - First import of a QBO customer ID creates the mapping
#   - Re-import of same QBO customer ID is skipped (idempotent)
#   - Notes are only set on first import, not overwritten
#   - Display name preference: displayName > companyName > null

class ImportQBOCustomersArgs:
    """Arguments for importing QBO customers. Supports pagination control via pageSize and pageLimit."""
    tenantId: TenantId                       # required, Tenant identifier for the import
    importer: QBOImporter                    # required, QBO adapter implementing fetchCustomers
    pageSize: number = None                  # optional, Soft cap on how many customers to fetch per page
    pageLimit: number = 50                   # optional, Maximum pages to walk (default 50, so 200×50=10k upper bound)

class ImportQBOCustomersResult:
    """Result summary of QBO customer import operation"""
    fetched: number                          # required, Total QBO customers fetched from adapter
    created: number                          # required, Count of new reeve customers created
    linked: number                           # required, Count of existing reeve customers linked to new QBO mapping
    skippedAlreadyImported: number           # required, Count of QBO customers skipped because already imported
    errors: ReadonlyArray<ImportError>       # required, Per-customer errors that occurred during import

class ImportError:
    """Individual customer import error"""
    externalId: string                       # required, QBO customer external ID that failed
    error: string                            # required, Error message

class IngestOutcome(Enum):
    """Outcome of ingesting a single QBO customer"""
    created = "created"
    linked = "linked"
    skipped_already_imported = "skipped_already_imported"

TenantId = primitive  # Tenant identifier type from domain

class QBOImporter:
    """Interface for QuickBooks Online adapter"""
    pass

class QBOCustomer:
    """QuickBooks Online customer data structure"""
    externalId: string                       # required, QBO customer ID
    emailAddress: string = None              # optional, Customer email for deduplication
    displayName: string = None               # optional, Display name from QBO
    companyName: string = None               # optional, Company name (fallback for display name)
    notes: string = None                     # optional, Customer notes
    raw: any                                 # required, Raw QBO payload for audit trail

class Customer:
    """Internal reeve customer entity"""
    id: CustomerId                           # required, Internal customer identifier

CustomerId = primitive  # Internal customer identifier type

async def importQBOCustomers(
    args: ImportQBOCustomersArgs,
) -> Promise<ImportQBOCustomersResult>:
    """
    Imports customers from QuickBooks Online, paginating through results and ingesting each customer. Implements idempotent import using imported_external_records tracking. Continues on per-customer errors and returns aggregate statistics.

    Preconditions:
      - args.tenantId must be valid
      - args.importer must implement fetchCustomers method
      - args.pageLimit defaults to 50 if not provided

    Postconditions:
      - Returns result.fetched = total customers retrieved from QBO
      - Returns result.created = count of new reeve customers created
      - Returns result.linked = count of existing customers linked to new QBO ids
      - Returns result.skippedAlreadyImported = count of customers already imported
      - Returns result.errors = array of per-customer failures
      - All successfully imported customers have entries in imported_external_records
      - Pagination stops when hasMore=false or pageLimit reached

    Side effects: Calls args.importer.fetchCustomers repeatedly for pagination, Calls ingestOne for each customer, Logs warnings for per-customer failures via logger.warn
    Idempotent: yes
    """
    ...

async def ingestOne(
    tenantId: TenantId,
    qbo: QBOCustomer,
) -> Promise<IngestOutcome>:
    """
    Ingests a single QBO customer into reeve. Checks for existing import (idempotency), finds or creates reeve customer by email (or always creates if no email), records the import mapping, and backfills invoice links. Returns outcome indicator.

    Preconditions:
      - tenantId must be valid
      - qbo.externalId must be present

    Postconditions:
      - Returns 'skipped_already_imported' if qbo.externalId already in imported_external_records for this tenant
      - Returns 'created' if new reeve customer was created (no email or email not found)
      - Returns 'linked' if existing reeve customer was found by email
      - Import record created in imported_external_records with source='qbo', externalType='customer', externalId=qbo.externalId
      - If qbo.emailAddress present, reeve customer found or created by that email
      - If qbo.emailAddress absent, new reeve customer always created
      - Backfills invoice-customer links for any invoices with matching externalId
      - Logs debug message if backfilled > 0 invoices

    Errors:
      - DatabaseError (Error): Persistence layer operations fail (findImportedRecord, findOrCreateCustomerByEmail, createCustomer, recordImport, backfillInvoiceCustomerLinks)
          source: persistence layer

    Side effects: Reads imported_external_records via findImportedRecord, Reads/writes customers via findOrCreateCustomerByEmail or createCustomer, Writes imported_external_records via recordImport, Updates external_invoices via backfillInvoiceCustomerLinks, Logs debug via logger.debug when backfilled > 0
    Idempotent: yes
    """
    ...

def preferredDisplayName(
    qbo: QBOCustomer,
) -> string | null:
    """
    Determines the best display name for a QBO customer. Prefers displayName (trimmed), falls back to companyName (trimmed), returns null if neither is available.

    Postconditions:
      - Returns qbo.displayName.trim() if displayName is truthy after trim
      - Returns qbo.companyName.trim() if displayName empty/missing and companyName is truthy after trim
      - Returns null if both displayName and companyName are empty/missing

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ImportQBOCustomersArgs', 'ImportQBOCustomersResult', 'ImportError', 'IngestOutcome', 'QBOImporter', 'QBOCustomer', 'Customer', 'importQBOCustomers', 'ingestOne', 'Error', 'preferredDisplayName']
