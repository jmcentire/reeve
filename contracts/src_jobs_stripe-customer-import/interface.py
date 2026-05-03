# === Stripe Customer Import (src_jobs_stripe-customer-import) v1 ===
#  Dependencies: ../adapters/imports/stripe-imports-interface, ../domain/types, ../observability/logger, ../persistence/customer-emails, ../persistence/customers, ../persistence/external-payments, ../persistence/imported-records
# Pulls customers from an operator's Stripe Connect account and maps each to a reeve customer via email-based deduplication, recording the (stripe, customer, cus_xxx) → customer.id mapping in imported_external_records. After each customer mapping, back-fills any Stripe payments that arrived before the customer was imported.

# Module invariants:
#   - DEFAULT_PAGE_LIMIT = 50
#   - Stripe customer external IDs are unique per tenant
#   - Email-based deduplication is case-sensitive (depends on findOrCreateCustomerByEmail implementation)
#   - Import source is always 'stripe'
#   - External type is always 'customer'
#   - Internal type is always 'customer'
#   - Per-customer errors never halt the entire import job
#   - Pagination continues until hasMore=false, nextCursor=null, or pageLimit reached

class ImportStripeCustomersArgs:
    """Arguments for importing Stripe customers"""
    tenantId: TenantId                       # required, Tenant identifier
    importer: StripeImporter                 # required, Stripe API adapter instance
    pageSize: number = None                  # optional, Number of customers per page to fetch
    pageLimit: number = None                 # optional, Maximum number of pages to fetch (defaults to 50)

class ImportStripeCustomersResult:
    """Result statistics from importing Stripe customers"""
    fetched: number                          # required, Total number of customers fetched from Stripe
    created: number                          # required, Number of new customers created
    linked: number                           # required, Number of customers linked to existing customers
    skippedAlreadyImported: number           # required, Number of customers skipped because already imported
    paymentsBackfilled: number               # required, Total number of payments back-filled with customer links
    errors: Array<ImportError>               # required, Array of per-customer import errors

class ImportError:
    """Per-customer import error record"""
    externalId: string                       # required, Stripe customer external ID that failed
    error: string                            # required, Error message

class IngestOutcome:
    """Result of ingesting a single Stripe customer"""
    kind: IngestOutcomeKind                  # required, Type of outcome: created new, linked existing, or skipped
    paymentsBackfilled: number               # required, Number of payments back-filled for this customer

class IngestOutcomeKind(Enum):
    """Discriminated outcome types for customer ingestion"""
    created = "created"
    linked = "linked"
    skipped_already_imported = "skipped_already_imported"

class StripeCustomer:
    """Stripe customer data from adapter (imported type)"""
    externalId: string                       # required, Stripe customer ID (e.g., cus_xxx)
    email: string | null = None              # optional, Customer email for deduplication
    name: string | null = None               # optional, Customer name
    description: string | null = None        # optional, Customer description
    raw: any                                 # required, Raw Stripe API response

TenantId = primitive  # Tenant identifier type (imported)

CustomerId = primitive  # Customer identifier type (imported and re-exported)

class Customer:
    """Domain customer type (imported)"""
    pass

class StripeImporter:
    """Stripe API adapter interface (imported)"""
    pass

async def importStripeCustomers(
    args: ImportStripeCustomersArgs,
) -> Promise<ImportStripeCustomersResult>:
    """
    Imports Stripe customers from the tenant's Stripe Connect account, creating or linking reeve customers and back-filling payments. Fetches customers in pages up to pageLimit (default 50), processing each customer individually. Per-customer errors are captured but do not halt the import.

    Preconditions:
      - args.tenantId must be a valid tenant identifier
      - args.importer must be a configured StripeImporter instance
      - args.pageLimit defaults to 50 if not provided
      - args.pageSize is optional and passed to importer.fetchCustomers if present

    Postconditions:
      - Returns statistics for fetched, created, linked, skipped customers
      - Returns total paymentsBackfilled across all customers
      - Returns array of errors for any customers that failed to import
      - All successfully imported customers have records in imported_external_records
      - All successfully imported customers have back-filled payment links

    Errors:
      - importer_fetch_error (Error): importer.fetchCustomers throws an exception
          propagation: Propagates to caller, halts entire import
      - per_customer_error (Error): ingestOne throws an exception for a single customer
          handling: Caught, logged via logger.warn, added to errors array, import continues

    Side effects: Calls importer.fetchCustomers up to pageLimit times, May create new customers via createCustomer, May link existing customers via findOrCreateCustomerByEmail, Records imports via recordImport, Back-fills payment customer links via backfillPaymentCustomerLinks, Logs warnings for per-customer failures via logger.warn, Logs debug messages for payment back-fills via logger.debug
    Idempotent: no
    """
    ...

async def ingestOne(
    tenantId: TenantId,
    stripe: StripeCustomer,
) -> Promise<IngestOutcome>:
    """
    Ingests a single Stripe customer: checks if already imported, creates or links a reeve customer via email dedup, records the import mapping, and back-fills any orphaned payments. Returns the outcome kind (created/linked/skipped) and number of payments back-filled.

    Preconditions:
      - tenantId must be a valid tenant identifier
      - stripe.externalId must be present

    Postconditions:
      - If already imported, returns kind='skipped_already_imported' with paymentsBackfilled=0
      - If stripe.email is present, finds or creates customer by email
      - If stripe.email is absent, creates new customer with display name and description
      - Records import mapping in imported_external_records
      - Back-fills payments referencing stripe.externalId
      - Returns kind='created' if new customer created, 'linked' if existing customer found
      - Returns actual count of paymentsBackfilled

    Errors:
      - database_error (Error): Any persistence function throws (findImportedRecord, findOrCreateCustomerByEmail, createCustomer, recordImport, backfillPaymentCustomerLinks)
          propagation: Propagates to caller

    Side effects: Queries findImportedRecord to check for duplicates, May call findOrCreateCustomerByEmail if email present, May call createCustomer if email absent, Calls recordImport to persist mapping, Calls backfillPaymentCustomerLinks to link payments, Logs debug message if paymentsBackfilled > 0
    Idempotent: yes
    """
    ...

def preferredDisplayName(
    stripe: StripeCustomer,
) -> string | null:
    """
    Determines the best display name for a Stripe customer by preferring trimmed name, falling back to trimmed description, or returning null if neither is available.

    Postconditions:
      - Returns stripe.name.trim() if stripe.name is truthy after trimming
      - Returns stripe.description.trim() if stripe.name is empty/null and stripe.description is truthy after trimming
      - Returns null if both name and description are empty/null

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ImportStripeCustomersArgs', 'ImportStripeCustomersResult', 'ImportError', 'IngestOutcome', 'IngestOutcomeKind', 'StripeCustomer', 'Customer', 'StripeImporter', 'importStripeCustomers', 'Error', 'ingestOne', 'preferredDisplayName']
