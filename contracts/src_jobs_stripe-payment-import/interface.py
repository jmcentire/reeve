# === Stripe Payment Import Job (src_jobs_stripe-payment-import) v1 ===
#  Dependencies: ../adapters/imports/stripe-imports-interface, ../domain/types, ../observability/logger, ../persistence/external-payments, ../persistence/imported-records
# Pulls charges from the operator's Stripe Connect account, upserts each into external_payments (versioned), and links to the reeve customer when the Stripe customer has already been imported. Payments referencing an unimported Stripe customer land with customer_id=NULL and external_customer_id set; the next stripe-customer-import pass back-fills via backfillPaymentCustomerLinks.

# Module invariants:
#   - DEFAULT_PAGE_LIMIT = 50
#   - Payments with externalCustomerId but no reeve customer link have customerId=NULL and externalCustomerId set
#   - Import records use externalType='invoice' and internalType='booking' for payment mappings
#   - All import records have source='stripe'
#   - Per-payment errors do not halt the entire import job; they are collected in result.errors

class ImportStripePaymentsArgs:
    """Arguments for importing Stripe payments for a tenant"""
    tenantId: TenantId                       # required, Tenant identifier
    importer: StripeImporter                 # required, Stripe importer adapter instance
    pageSize: number = None                  # optional, Number of payments per page to fetch from Stripe API
    pageLimit: number = 50                   # optional, Maximum number of pages to process

class ImportStripePaymentsResult:
    """Result summary from importing Stripe payments"""
    fetched: number                          # required, Total number of payments fetched from Stripe
    inserted: number                         # required, Number of new payment records created
    versioned: number                        # required, Number of existing payment records updated with new version
    unchanged: number                        # required, Number of payments that matched existing records exactly
    customerLinksFound: number               # required, Number of payments successfully linked to reeve customers
    customerLinksMissing: number             # required, Number of payments with external customer ID but no reeve customer link
    errors: Array<ErrorDetail>               # required, Per-payment errors encountered during import

class ErrorDetail:
    """Detail of a payment import error"""
    externalId: string                       # required, Stripe payment external ID
    error: string                            # required, Error message

class IngestOutcome:
    """Result of ingesting a single Stripe payment"""
    action: IngestAction                     # required, What action was taken on the payment record
    customerLinked: boolean                  # required, Whether the payment was linked to a reeve customer
    paymentId: ExternalPaymentId             # required, ID of the external payment record

class IngestAction(Enum):
    """Action taken when upserting a payment"""
    inserted = "inserted"
    versioned = "versioned"
    unchanged = "unchanged"

TenantId = primitive  # Tenant identifier from domain types

CustomerId = primitive  # Reeve customer identifier from domain types

ExternalPaymentId = primitive  # External payment record identifier

class StripeImporter:
    """Stripe API adapter interface"""
    pass

class StripePayment:
    """Stripe payment data transfer object"""
    pass

async def importStripePayments(
    args: ImportStripePaymentsArgs,
) -> Promise<ImportStripePaymentsResult>:
    """
    Fetches Stripe payments in pages, upserts each into external_payments, links to reeve customers when possible, and records import mappings. Continues until pageLimit is reached or no more pages are available.

    Preconditions:
      - args.tenantId must be a valid tenant identifier
      - args.importer must implement StripeImporter interface with fetchPayments method

    Postconditions:
      - Returns result with fetched, inserted, versioned, unchanged, customerLinksFound, customerLinksMissing counts
      - Result.errors contains details of any per-payment failures
      - All successfully ingested payments are upserted to external_payments table
      - All successfully ingested payments are recorded in imported_records table

    Errors:
      - ImporterFetchFailure (Exception): args.importer.fetchPayments throws exception
          tenantId: args.tenantId
          source: importer.fetchPayments

    Side effects: Calls args.importer.fetchPayments() multiple times with pagination cursor, Calls upsertExternalPayment for each fetched payment, Calls recordImport for each successfully ingested payment, Logs warnings via logger.warn for per-payment failures
    Idempotent: no
    """
    ...

async def ingestOne(
    tenantId: TenantId,
    payment: StripePayment,
) -> Promise<IngestOutcome>:
    """
    Ingests a single Stripe payment: resolves customer link if possible, upserts to external_payments, records import mapping, and returns outcome details.

    Preconditions:
      - tenantId must be a valid tenant identifier
      - payment must have valid externalId, amountCents, currency, status, and occurredAt

    Postconditions:
      - Payment is upserted to external_payments with customerId linked if Stripe customer was previously imported
      - Import record created in imported_records mapping (stripe, invoice, externalId) to payment.id
      - Returns outcome with action (inserted/versioned/unchanged), customerLinked boolean, and paymentId

    Errors:
      - UpsertFailure (Exception): upsertExternalPayment throws exception
          tenantId: tenantId
          externalId: payment.externalId
      - RecordImportFailure (Exception): recordImport throws exception
          tenantId: tenantId
          externalId: payment.externalId

    Side effects: Calls findReeveCustomerForStripeId if payment.externalCustomerId is present, Calls upsertExternalPayment with payment data and resolved customerId, Calls recordImport with payment mapping details
    Idempotent: no
    """
    ...

async def findReeveCustomerForStripeId(
    tenantId: TenantId,
    externalCustomerId: string,
) -> Promise<CustomerId | null>:
    """
    Looks up the reeve CustomerId for a given Stripe customer external ID by querying the imported_records table. Returns null if no mapping exists.

    Preconditions:
      - tenantId must be a valid tenant identifier
      - externalCustomerId must be a non-empty string

    Postconditions:
      - Returns CustomerId if imported_records contains mapping for (tenantId, 'stripe', 'customer', externalCustomerId)
      - Returns null if no mapping exists

    Errors:
      - FindImportedRecordFailure (Exception): findImportedRecord throws exception
          tenantId: tenantId
          externalCustomerId: externalCustomerId

    Side effects: Calls findImportedRecord(tenantId, 'stripe', 'customer', externalCustomerId)
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ImportStripePaymentsArgs', 'ImportStripePaymentsResult', 'ErrorDetail', 'IngestOutcome', 'IngestAction', 'StripeImporter', 'StripePayment', 'importStripePayments', 'ingestOne', 'findReeveCustomerForStripeId']
