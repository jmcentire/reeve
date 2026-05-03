# === Imported Records Ledger (src_persistence_imported-records) v1 ===
#  Dependencies: ../domain/types, ./tenant-context
# Generic import-tracking ledger that records mappings from (source, external_type, external_id) to (internal_type, internal_id) and prevents re-imports. Used by all import paths (QBO, Stripe, CSV) to track which external records have been imported and their corresponding internal identifiers.

# Module invariants:
#   - The combination (tenant_id, source, external_type, external_id) is unique in the database (enforced by ON CONFLICT clause)
#   - Once an import mapping is recorded, the internal_id for that external identity cannot be changed via recordImport
#   - All database operations are scoped to a tenant context via withTenant
#   - The imported_at timestamp is set by the database on insert and is immutable

class ImportSource(Enum):
    """Source system from which records are imported"""
    qbo = "qbo"
    stripe = "stripe"
    csv = "csv"

class ExternalType(Enum):
    """Type of the external entity being imported"""
    customer = "customer"
    invoice = "invoice"
    invoice_line = "invoice_line"
    item = "item"

class InternalType(Enum):
    """Type of the internal entity created from import"""
    customer = "customer"
    booking = "booking"
    service = "service"

class ImportedRecord:
    """Represents a mapping between an external record and its imported internal counterpart"""
    tenantId: TenantId                       # required, The tenant that owns this import mapping
    source: ImportSource                     # required, The source system (qbo, stripe, csv)
    externalType: ExternalType               # required, Type of the external entity
    externalId: string                       # required, Identifier in the external system
    internalType: InternalType               # required, Type of the internal entity created
    internalId: string                       # required, Identifier in the internal system
    importedAt: Date                         # required, Timestamp when the import was recorded
    raw: Record<string, unknown> | null      # required, Optional raw external record data

class Row:
    """Database row representation with snake_case column names"""
    tenant_id: string                        # required
    source: ImportSource                     # required
    external_type: ExternalType              # required
    external_id: string                      # required
    internal_type: InternalType              # required
    internal_id: string                      # required
    imported_at: Date                        # required
    raw: Record<string, unknown> | null      # required

class RecordImportArgs:
    """Arguments for recording a new import"""
    source: ImportSource                     # required
    externalType: ExternalType               # required
    externalId: string                       # required
    internalType: InternalType               # required
    internalId: string                       # required
    raw: Record<string, unknown> | null = None # optional

def rowToRecord(
    row: Row,
) -> ImportedRecord:
    """
    Transforms a database row (snake_case) to an ImportedRecord (camelCase). Performs field name mapping and type assertion for tenantId.

    Postconditions:
      - Returned record contains same data as input row with camelCase field names
      - tenantId is cast from string to TenantId type

    Side effects: none
    Idempotent: no
    """
    ...

async def recordImport(
    tenantId: TenantId,
    args: RecordImportArgs,
) -> Promise<ImportedRecord>:
    """
    Records an import mapping. Uses INSERT ... ON CONFLICT DO NOTHING to ensure idempotency - re-recording the same (tenant_id, source, external_type, external_id) is a no-op, leaving the existing internal_id intact. Returns the row that exists in the table after the call (existing or newly inserted).

    Postconditions:
      - A record exists in imported_external_records table for the given (tenantId, source, externalType, externalId)
      - If record was new, it contains the provided internalType and internalId
      - If record already existed, the existing internalId is preserved (not updated)
      - Returned ImportedRecord matches the row in the database

    Errors:
      - RowMissing (Error): INSERT succeeds but subsequent SELECT returns no row
          message: recordImport: insert succeeded but row missing

    Side effects: Inserts row into imported_external_records table (if not exists), Executes two database queries via withTenant
    Idempotent: yes
    """
    ...

async def findImportedRecord(
    tenantId: TenantId,
    source: ImportSource,
    externalType: ExternalType,
    externalId: string,
) -> Promise<ImportedRecord | null>:
    """
    Finds an existing import record by its external identity (source, externalType, externalId). Returns null if no matching record exists.

    Postconditions:
      - Returns ImportedRecord if matching record exists in tenant scope
      - Returns null if no matching record exists

    Side effects: Executes SELECT query via withTenant
    Idempotent: no
    """
    ...

async def listImportedRecordsByInternal(
    tenantId: TenantId,
    internalType: InternalType,
    internalId: string,
) -> Promise<readonly ImportedRecord[]>:
    """
    Lists all import records that map to a given internal entity (internalType, internalId). Results are ordered by importedAt descending (most recent first).

    Postconditions:
      - Returns array of all ImportedRecords matching the internal identifier within tenant scope
      - Results are ordered by importedAt DESC (most recent first)
      - Returns empty array if no matching records exist

    Side effects: Executes SELECT query via withTenant
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ImportSource', 'ExternalType', 'InternalType', 'ImportedRecord', 'Row', 'RecordImportArgs', 'rowToRecord', 'recordImport', 'Error', 'findImportedRecord', 'listImportedRecordsByInternal']
