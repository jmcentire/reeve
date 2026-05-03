# === Customer Compliance (src_persistence_customer-compliance) v1 ===
#  Dependencies: ../domain/types, ../storage/r2, ./events, ./tenant-context
# Customer-level compliance flows for GDPR/CCPA subject access requests (SAR) and right-to-deletion. Exports all customer data (including merged aliases) into a JSON document, and deletes customer records with proper cascade and anonymization handling. Follows customers.merged_into_id chain to resolve canonical identity plus all aliases in a single operation.

# Module invariants:
#   - customers.merged_into_id forms a DAG (acyclic except for pathological concurrent merges); UNION dedup prevents infinite recursion
#   - Canonical customer always has merged_into_id IS NULL
#   - Aliases in cascade result are always sorted by id ASC after canonical
#   - External invoices and payments are anonymized (not deleted) to preserve tax records
#   - Actions are anonymized (not deleted) to preserve audit chain
#   - Events table is never modified by compliance flows (v0 limitation)
#   - Audit event customer.data_deleted is emitted in same transaction as cascade delete
#   - R2 delete failures do not roll back database transaction
#   - Recording keys in audit event payload allow recovery of orphaned objects

class CustomerCascade:
    """Represents a canonical customer and all merged aliases. canonicalId is the root (merged_into_id IS NULL); allIds contains the canonical followed by aliases in id-asc order. Always non-empty when returned (vs null)."""
    canonicalId: CustomerId                  # required, The canonical (root) customer ID with merged_into_id IS NULL
    allIds: readonly CustomerId[]            # required, canonicalId followed by alias ids in stable id-asc order. Always non-empty.

class RecordingExport:
    """A single recording object with a signed URL for SAR download"""
    objectKey: string                        # required, R2 object key for the recording
    signedUrl: string                        # required, Pre-signed URL for customer download

class CustomerExport:
    """Complete export of all data associated with a customer and their aliases for SAR compliance"""
    tenantId: TenantId                       # required
    canonicalCustomerId: CustomerId          # required
    aliasCustomerIds: readonly CustomerId[]  # required
    exportedAt: string                       # required, ISO timestamp of export
    customers: readonly Record<string, unknown>[] # required
    emails: readonly Record<string, unknown>[] # required
    phones: readonly Record<string, unknown>[] # required
    addresses: readonly Record<string, unknown>[] # required
    conversations: readonly Record<string, unknown>[] # required
    messages: readonly Record<string, unknown>[] # required
    bookings: readonly Record<string, unknown>[] # required
    invoices: readonly Record<string, unknown>[] # required
    payments: readonly Record<string, unknown>[] # required
    externalInvoices: readonly Record<string, unknown>[] # required
    externalPayments: readonly Record<string, unknown>[] # required
    voiceCalls: readonly Record<string, unknown>[] # required
    recordings: readonly RecordingExport[]   # required
    recordingErrors: readonly { readonly customerId: CustomerId; readonly error: string }[] # required, Per-customer-id storage failures during recording enumeration. Export succeeds with partial data when non-empty.
    actions: readonly Record<string, unknown>[] # required

class ExportCustomerArgs:
    """Arguments for exportCustomerData function"""
    tenantId: TenantId                       # required
    customerId: CustomerId                   # required
    storage: ObjectStorage                   # required
    signedUrlTtlSeconds: number = None       # optional

class DeleteCustomerArgs:
    """Arguments for deleteCustomerData function"""
    tenantId: TenantId                       # required
    customerId: CustomerId                   # required
    storage: ObjectStorage                   # required
    operatorId: OperatorId                   # required, Operator who initiated the deletion. Recorded on audit event.

class DeleteCustomerResult:
    """Result of customer deletion including DB and R2 operations"""
    customerIdsDeleted: readonly CustomerId[] # required, All customer IDs deleted from database
    recordingsDeleted: readonly string[]     # required, R2 object keys successfully deleted
    recordingDeleteErrors: readonly { readonly key: string; readonly error: string }[] # required, Per-key R2 delete failures. DB delete commits regardless; these are orphans requiring manual cleanup.

async def findCustomerCascade(
    tenantId: TenantId,
    startId: CustomerId,
) -> Promise<CustomerCascade | null>:
    """
    Resolve every customer id that is 'the same person' as the input: the canonical (root, merged_into_id IS NULL) followed by every alias whose merged_into_id chain ends at the canonical. Returns null if input id doesn't exist (RLS-isolated lookup) or if the input is an orphaned alias whose chain leads nowhere. Uses recursive CTEs with UNION (deduplicating) to prevent infinite loops from pathological cycles in merged_into_id.

    Postconditions:
      - If non-null, result.canonicalId has merged_into_id IS NULL
      - If non-null, result.allIds[0] === result.canonicalId
      - If non-null, result.allIds has length >= 1
      - Aliases in result.allIds are sorted by id ASC (excluding canonicalId at index 0)

    Errors:
      - database_error (Error): client.query throws (connection failure, timeout, SQL error)

    Side effects: Executes two recursive SQL queries via withTenant
    Idempotent: no
    """
    ...

async def exportCustomerData(
    args: ExportCustomerArgs,
) -> Promise<CustomerExport | null>:
    """
    Gather everything reeve has about one customer (and any merged aliases) into a JSON document for SAR (subject access request) compliance. Exports customer records, emails, phones, addresses, conversations, messages, bookings, invoices, payments, external invoices/payments, voice calls, recordings (with signed URLs), and actions. Partial recording failures are captured in recordingErrors rather than failing the entire export.

    Postconditions:
      - Returns null if customer cascade not found
      - If non-null, exportedAt is ISO timestamp of export execution
      - If non-null, aliasCustomerIds excludes canonicalCustomerId
      - Recording errors are captured in recordingErrors, not thrown
      - All database tables queried with customer_id = ANY(cascade.allIds)

    Errors:
      - database_error (Error): withTenant or client.query throws
      - storage_enumeration_failure (Error): storage.listRecordingsForCustomer or getRecordingSignedUrl throws for any customer
          handling: Caught per customer ID and recorded in recordingErrors array; export continues

    Side effects: Reads from 13 database tables (customers, customer_emails, customer_phones, customer_addresses, conversations, messages, bookings, invoices, payments, external_invoices, external_payments, voice_calls, actions), Lists R2 objects per customer via storage.listRecordingsForCustomer, Generates signed URLs via storage.getRecordingSignedUrl
    Idempotent: no
    """
    ...

async def deleteCustomerData(
    args: DeleteCustomerArgs,
) -> Promise<DeleteCustomerResult>:
    """
    Delete every database row and R2 object that belongs to a customer cascade. Deletes messages, conversations, voice_calls, recordings, bookings, invoices, payments, customer_phones, customer_emails, customer_addresses. Anonymizes external_invoices, external_payments, and actions (sets customer_id to NULL) because they serve as tax/audit records. Idempotent: returns empty result if customer already deleted. Emits customer.data_deleted audit event in same transaction as cascade delete. R2 delete failures are caught per key and recorded in recordingDeleteErrors rather than aborting.

    Postconditions:
      - If cascade not found, returns empty result (customerIdsDeleted: [], recordingsDeleted: [], recordingDeleteErrors: [])
      - Database transaction anonymizes actions, external_invoices, external_payments (customer_id -> NULL)
      - Database transaction deletes payments, invoices, bookings, customers (aliases first, then canonical)
      - Audit event customer.data_deleted emitted in same transaction with recording_keys in payload
      - R2 deletion happens outside transaction; failures captured in recordingDeleteErrors
      - customerIdsDeleted contains all IDs from cascade
      - recordingsDeleted contains keys successfully deleted from R2

    Errors:
      - database_error (Error): withTenant or client.query throws during transaction
      - storage_list_failure (Error): storage.listRecordingsForCustomer throws
      - storage_delete_failure (Error): storage.deleteObject throws for any key
          handling: Caught per key and recorded in recordingDeleteErrors; DB commit proceeds

    Side effects: Enumerates R2 recordings before deletion via storage.listRecordingsForCustomer, Updates actions, external_invoices, external_payments (SET customer_id = NULL), Deletes from payments, invoices, bookings, customers tables, Emits customer.data_deleted event via emitEventIn, Deletes R2 objects via storage.deleteObject
    Idempotent: yes
    """
    ...

def parseCallIdFromKey(
    key: string,
) -> string | null:
    """
    Extract call ID from R2 recording key. Expected format: recordings/<tenant>/<customer>/<callId>.<ext>. Returns null if pattern doesn't match.

    Postconditions:
      - Returns null if key does not match pattern /\/([^\/]+)\.[^\/]+$/
      - Returns captured group 1 (call ID) if pattern matches

    Side effects: none
    Idempotent: no
    """
    ...

def parseExtensionFromKey(
    key: string,
) -> string | null:
    """
    Extract file extension from R2 recording key. Returns null if pattern doesn't match.

    Postconditions:
      - Returns null if key does not match pattern /\.([^.\/]+)$/
      - Returns captured group 1 (extension) if pattern matches

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['CustomerCascade', 'RecordingExport', 'CustomerExport', 'ExportCustomerArgs', 'DeleteCustomerArgs', 'DeleteCustomerResult', 'findCustomerCascade', 'Error', 'exportCustomerData', 'deleteCustomerData', 'parseCallIdFromKey', 'parseExtensionFromKey']
