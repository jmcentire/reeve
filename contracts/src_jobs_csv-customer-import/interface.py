# === CSV Customer Import Job (src_jobs_csv-customer-import) v1 ===
#  Dependencies: ../adapters/imports/csv, ../domain/types, ../observability/logger, ../persistence/customer-emails, ../persistence/imported-records
# Imports customer records from CSV files (Squarespace exports, Excel files, Google Sheets downloads). Parses CSV content, applies field mappings, deduplicates by email, records provenance in imported_external_records ledger, and returns per-row statistics. Idempotent when re-run with the same importLabel; treats different labels as distinct sources.

# Module invariants:
#   - Import provenance always uses source='csv', externalType='customer', internalType='customer'
#   - Email-based deduplication: multiple CSV rows with same email collapse to one customer record
#   - First-seen-wins policy: displayName and notes from later imports are discarded for existing customers
#   - Idempotency keyed on (tenantId, source='csv', externalType='customer', externalId)
#   - Different importLabel values are treated as distinct import sources
#   - Raw CSV data is preserved in imported_external_records with _line metadata

class ImportCsvCustomersArgs:
    """Arguments for the CSV customer import job"""
    tenantId: TenantId                       # required, The tenant context for the import
    csvContent: string                       # required, Raw CSV file content to import
    mapping: CsvCustomerMapping              # required, Column-to-field mapping configuration
    importLabel: string                      # required, Namespacing label for synthetic external_ids. Same label on re-run = idempotent; new label = fresh ingest. Must be non-empty after trimming.

class ImportCsvCustomersResult:
    """Result statistics from CSV customer import"""
    fetched: number                          # required, Total number of customer rows successfully parsed from CSV
    created: number                          # required, Number of new customer records created
    linked: number                           # required, Number of existing customers linked (email matched)
    skippedAlreadyImported: number           # required, Number of rows skipped due to idempotency (already imported)
    errors: Array<ErrorDetail>               # required, Per-row errors encountered during import

class ErrorDetail:
    """Details of a single import error"""
    lineNumber: number                       # required, CSV line number where error occurred
    error: string                            # required, Error message describing the failure

class ParsedCustomerForIngest:
    """Internal representation of a parsed CSV customer row ready for ingestion"""
    externalId: string                       # required, External identifier (from CSV or synthetic based on importLabel)
    email: string                            # required, Customer email address (used for deduplication)
    displayName: string | null               # required, Customer display name (optional)
    notes: string | null                     # required, Customer notes (optional)
    lineNumber: number                       # required, Source CSV line number for error reporting
    raw: Record<string, string>              # required, Raw CSV row data as key-value pairs

class IngestOutcome(Enum):
    """Result of ingesting a single customer row"""
    created = "created"
    linked = "linked"
    skipped_already_imported = "skipped_already_imported"

TenantId = primitive  # Tenant identifier (imported from domain types)

CsvCustomerMapping = primitive  # CSV column mapping configuration (imported from csv adapter)

class Customer:
    """Customer domain entity (imported from domain types)"""
    id: string                               # required, Internal customer identifier

async def importCsvCustomers(
    args: ImportCsvCustomersArgs,
) -> Promise<ImportCsvCustomersResult>:
    """
    Imports customer records from CSV content. Parses CSV, applies field mapping, deduplicates by email, records provenance, and returns statistics. Idempotent when re-run with same importLabel.

    Preconditions:
      - args.importLabel must be non-empty after trimming whitespace

    Postconditions:
      - Returns result with fetched = number of successfully parsed customer rows
      - Returns result with created + linked + skippedAlreadyImported <= fetched
      - Each error in result.errors corresponds to a failed row with lineNumber and error message
      - All successfully ingested rows have provenance recorded in imported_external_records

    Errors:
      - empty_import_label (Error): importLabel is empty or whitespace-only after trimming
          message: importCsvCustomers: importLabel is required and must be non-empty
      - csv_parse_failure (Error): parseCsv throws an exception parsing csvContent
      - mapping_application_failure (Error): applyCustomerMapping throws an exception

    Side effects: Parses CSV content via parseCsv, Applies customer mapping via applyCustomerMapping, Creates or links customer records via findOrCreateCustomerByEmail, Records import provenance via recordImport, Logs warnings for per-row failures via logger.warn
    Idempotent: no
    """
    ...

async def ingestOne(
    tenantId: TenantId,
    parsed: ParsedCustomerForIngest,
) -> Promise<IngestOutcome>:
    """
    Ingests a single parsed customer row. Checks for existing import (idempotency), finds or creates customer by email, records import provenance, and returns outcome (created/linked/skipped).

    Preconditions:
      - parsed.externalId must be valid for lookup in imported_external_records
      - parsed.email must be a valid email string

    Postconditions:
      - Returns 'skipped_already_imported' if (tenantId, source='csv', externalType='customer', externalId) exists in imported_external_records
      - Returns 'created' if new customer was created via findOrCreateCustomerByEmail
      - Returns 'linked' if existing customer was found via findOrCreateCustomerByEmail
      - Import record is created in imported_external_records with source='csv', externalType='customer', internalType='customer', and raw data including _line field

    Errors:
      - find_imported_record_failure (Error): findImportedRecord throws an exception
      - find_or_create_customer_failure (Error): findOrCreateCustomerByEmail throws an exception
      - record_import_failure (Error): recordImport throws an exception

    Side effects: Queries imported_external_records via findImportedRecord, Creates or finds customer via findOrCreateCustomerByEmail (displayName/notes only applied at create time), Records import in imported_external_records via recordImport
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ImportCsvCustomersArgs', 'ImportCsvCustomersResult', 'ErrorDetail', 'ParsedCustomerForIngest', 'IngestOutcome', 'Customer', 'importCsvCustomers', 'Error', 'ingestOne']
