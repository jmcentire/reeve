# === QBO Invoice Import Job (src_jobs_qbo-invoice-import) v1 ===
#  Dependencies: ../adapters/imports/qbo-interface, ../domain/types, ../observability/logger, ../persistence/external-invoices, ../persistence/imported-records
# Imports QuickBooks Online invoices with line items via adapter, upserts into external_invoices and external_invoice_lines tables, and links to Reeve customers when QBO customers have already been imported. Invoices referencing un-imported QBO customers are stored with customer_id NULL and external_customer_id set for later backfilling.

# Module invariants:
#   - DEFAULT_PAGE_LIMIT = 50
#   - externalVendor is always 'qbo' for all invoices
#   - internalType is always 'booking' in recordImport calls
#   - Invoices with unresolved customers have customer_id NULL and external_customer_id set
#   - recordImport uses ON CONFLICT DO NOTHING to preserve first import timestamp
#   - Per-invoice errors do not stop processing of remaining invoices

class ImportQBOInvoicesArgs:
    """Arguments for the QBO invoice import job"""
    tenantId: TenantId                       # required, Tenant context for the import
    importer: QBOImporter                    # required, QBO adapter instance that fetches invoices
    pageSize: number = None                  # optional, Number of invoices to fetch per page
    pageLimit: number = 50                   # optional, Maximum number of pages to fetch

class ImportQBOInvoicesResult:
    """Statistics and errors from invoice import run"""
    fetched: number                          # required, Total invoices retrieved from QBO
    inserted: number                         # required, Number of new invoice records created
    updated: number                          # required, Number of existing invoice records updated
    linesWritten: number                     # required, Total invoice line items written
    customerLinksFound: number               # required, Invoices successfully linked to Reeve customers
    customerLinksMissing: number             # required, Invoices with external_customer_id but no Reeve customer match
    errors: Array<ErrorDetail>               # required, Per-invoice processing errors

class ErrorDetail:
    """Error information for a failed invoice"""
    externalId: string                       # required, QBO invoice external ID
    error: string                            # required, Error message

class IngestOutcome:
    """Result of ingesting a single invoice"""
    action: string                           # required, Either 'inserted' or 'updated'
    lineCount: number                        # required, Number of line items written for this invoice
    customerLinked: boolean                  # required, Whether invoice was linked to a Reeve customer
    invoiceId: ExternalInvoiceId             # required, ID of the upserted external invoice record

TenantId = primitive  # Tenant identifier from domain types

CustomerId = primitive  # Reeve customer identifier from domain types

ExternalInvoiceId = primitive  # External invoice identifier from persistence layer

class QBOImporter:
    """QuickBooks Online adapter interface"""
    pass

class QBOInvoice:
    """QuickBooks Online invoice data structure"""
    pass

async def importQBOInvoices(
    args: ImportQBOInvoicesArgs,
) -> Promise<ImportQBOInvoicesResult>:
    """
    Main entry point for QBO invoice import job. Fetches invoices page-by-page from QBO adapter, ingests each into external_invoices table with line items, links to customers when possible, and accumulates statistics. Errors on individual invoices are logged and collected but do not halt processing.

    Preconditions:
      - args.tenantId must be valid
      - args.importer must implement fetchInvoices method

    Postconditions:
      - Returns statistics covering all fetched pages up to pageLimit
      - All successfully ingested invoices are upserted in external_invoices
      - All successfully ingested invoices are recorded in imported_records
      - Errors array contains details for any failed invoice ingestions
      - Customer links are resolved for invoices where QBO customer was previously imported

    Errors:
      - FetchFailure (Exception): importer.fetchInvoices throws exception
          propagated: true
      - PerInvoiceError (Handled): ingestOne throws exception for a single invoice
          captured_in: errors array
          logged: true

    Side effects: Calls importer.fetchInvoices for each page, Writes to external_invoices table via upsertExternalInvoice, Writes to external_invoice_lines table via upsertExternalInvoice, Writes to imported_records table via recordImport, Logs warnings for per-invoice failures
    Idempotent: no
    """
    ...

async def ingestOne(
    tenantId: TenantId,
    invoice: QBOInvoice,
) -> Promise<IngestOutcome>:
    """
    Ingests a single QBO invoice: resolves Reeve customer ID if QBO customer was previously imported, upserts invoice with line items into external_invoices and external_invoice_lines, and records the import mapping. Returns action taken and linking outcome.

    Preconditions:
      - invoice.externalId is set
      - invoice.lines is an array

    Postconditions:
      - Invoice is upserted in external_invoices with externalVendor='qbo'
      - Line items are upserted in external_invoice_lines
      - Import record is created in imported_records with source='qbo', externalType='invoice', internalType='booking'
      - customerId is set if QBO customer mapping exists, else NULL
      - Returns action='inserted' or 'updated' matching upsert result

    Errors:
      - UpsertFailure (Exception): upsertExternalInvoice throws exception
          propagated: true
      - RecordImportFailure (Exception): recordImport throws exception
          propagated: true

    Side effects: Calls findReeveCustomerForQBOId to resolve customer mapping, Calls upsertExternalInvoice to write invoice and lines, Calls recordImport to log import mapping
    Idempotent: yes
    """
    ...

async def findReeveCustomerForQBOId(
    tenantId: TenantId,
    externalCustomerId: string,
) -> Promise<CustomerId | null>:
    """
    Looks up Reeve customer ID for a given QBO external customer ID by querying imported_records for source='qbo', externalType='customer'. Returns null if no mapping exists.

    Preconditions:
      - tenantId is valid
      - externalCustomerId is non-empty string

    Postconditions:
      - Returns CustomerId if mapping exists in imported_records
      - Returns null if no mapping found

    Errors:
      - QueryFailure (Exception): findImportedRecord throws exception
          propagated: true

    Side effects: Queries imported_records via findImportedRecord
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ImportQBOInvoicesArgs', 'ImportQBOInvoicesResult', 'ErrorDetail', 'IngestOutcome', 'QBOImporter', 'QBOInvoice', 'importQBOInvoices', 'Handled', 'ingestOne', 'findReeveCustomerForQBOId']
