# === Stripe Imports Interface (src_adapters_imports_stripe-imports-interface) v1 ===
#  Dependencies: ../../domain/types
# TypeScript interface definitions for Stripe Connect data import adapter. Provides tenant-scoped access to Stripe customers and payment charges via connected account context. Used for customer deduplication (via email) and historical revenue signals for pricing model analysis. All data access is scoped to the operator's connected_account_id stored in the signet vault.

# Module invariants:
#   - All operations are tenant-scoped via connected_account_id from signet vault
#   - Stripe API calls use connected account context, never platform context
#   - Customer emails are always lowercased for consistent deduplication
#   - Currency codes are always lowercase ISO-4217 format
#   - Pagination cursors are opaque Stripe record IDs (cus_xxx, ch_xxx, pi_xxx)
#   - nextCursor is null if and only if hasMore is false
#   - All raw fields preserve complete Stripe API response data

class StripeCustomer:
    """Represents a Stripe customer record with normalized fields and raw API response data. Email is lowercased for deduplication against reeve customers."""
    externalId: string                       # required, Stripe customer ID in format 'cus_xxx'
    email: string | null                     # required, Lowercased email address for deduplication
    name: string | null                      # required, Customer display name
    phone: string | null                     # required, Customer phone number
    description: string | null               # required, Customer description field
    metaCreatedAt: Date | null               # required, Timestamp when customer was created in Stripe
    raw: Record<string, unknown>             # required, Complete raw Stripe API response object

class StripePayment:
    """Represents a Stripe charge or payment intent with normalized payment data. Provides historical revenue signal for pricing model analysis."""
    externalId: string                       # required, Stripe charge ID (ch_xxx) or payment intent ID (pi_xxx)
    externalCustomerId: string | null        # required, Associated Stripe customer ID in format 'cus_xxx'
    amountCents: number                      # required, Payment amount in cents
    currency: string                         # required, Lowercase ISO-4217 currency code
    status: PaymentStatus                    # required, Current payment status
    description: string | null               # required, Payment description
    occurredAt: Date                         # required, Timestamp from charge.created field
    refundedAmountCents: number              # required, Total amount refunded in cents
    raw: Record<string, unknown>             # required, Complete raw Stripe API response object

class PaymentStatus(Enum):
    """Enumeration of possible Stripe payment statuses"""
    succeeded = "succeeded"
    pending = "pending"
    failed = "failed"
    refunded = "refunded"
    partially_refunded = "partially_refunded"
    canceled = "canceled"
    unknown = "unknown"

class FetchStripeCustomersArgs:
    """Input parameters for paginated customer fetching. Cursor is a Stripe record ID (cus_xxx) passed via starting_after parameter."""
    tenantId: TenantId                       # required, Tenant identifier for scoped data access
    pageSize: number = None                  # optional, Number of customers to fetch per page
    cursor: string | null = None             # optional, Stripe pagination cursor (customer ID for starting_after parameter)

class FetchStripeCustomersResult:
    """Paginated result set of Stripe customers with continuation cursor"""
    customers: StripeCustomer[]              # required, Array of customer records in current page
    nextCursor: string | null                # required, Cursor for next page, null if no more pages
    hasMore: boolean                         # required, True if additional pages are available

class FetchStripePaymentsArgs:
    """Input parameters for paginated payment fetching. Cursor is a Stripe record ID passed via starting_after parameter."""
    tenantId: TenantId                       # required, Tenant identifier for scoped data access
    pageSize: number = None                  # optional, Number of payments to fetch per page
    cursor: string | null = None             # optional, Stripe pagination cursor (charge/payment intent ID for starting_after parameter)

class FetchStripePaymentsResult:
    """Paginated result set of Stripe payments with continuation cursor"""
    payments: StripePayment[]                # required, Array of payment records in current page
    nextCursor: string | null                # required, Cursor for next page, null if no more pages
    hasMore: boolean                         # required, True if additional pages are available

class StripeImporter:
    """Interface contract for Stripe data import operations. Implementations must fetch data using tenant-scoped connected account context from signet vault."""
    fetchCustomers: Function                 # required, Async method to fetch paginated Stripe customers
    fetchPayments: Function                  # required, Async method to fetch paginated Stripe payments

async def fetchCustomers(
    args: FetchStripeCustomersArgs,
) -> Promise<FetchStripeCustomersResult>:
    """
    Fetches paginated Stripe customer records for a tenant. Uses the operator's connected_account_id from signet vault to make tenant-scoped API calls. Returns customer data normalized for deduplication against reeve customers via email.

    Preconditions:
      - args.tenantId must be a valid TenantId
      - Tenant must have connected_account_id stored in signet vault under (stripe, 'connected_account_id')
      - If args.cursor is provided, it must be a valid Stripe customer ID from a previous result
      - If args.pageSize is provided, it should be a positive integer

    Postconditions:
      - Returns customers array with normalized StripeCustomer objects
      - All email addresses in returned customers are lowercased
      - nextCursor is null if and only if hasMore is false
      - customers array is readonly
      - All customer raw fields contain the complete Stripe API response

    Errors:
      - MissingConnectedAccount (ConfigurationError): Tenant does not have connected_account_id in signet vault
      - StripeAPIError (ExternalServiceError): Stripe API returns error response
      - InvalidCursor (ValidationError): Provided cursor is not a valid Stripe customer ID
      - AuthenticationFailure (AuthenticationError): Connected account credentials are invalid or expired

    Side effects: Makes external API call to Stripe API with connected account context, Reads connected_account_id from signet vault for tenant
    Idempotent: yes
    """
    ...

async def fetchPayments(
    args: FetchStripePaymentsArgs,
) -> Promise<FetchStripePaymentsResult>:
    """
    Fetches paginated Stripe payment (charge/payment intent) records for a tenant. Uses the operator's connected_account_id from signet vault to make tenant-scoped API calls. Returns payment data including amounts, refunds, and status for pricing model analysis.

    Preconditions:
      - args.tenantId must be a valid TenantId
      - Tenant must have connected_account_id stored in signet vault under (stripe, 'connected_account_id')
      - If args.cursor is provided, it must be a valid Stripe charge or payment intent ID from a previous result
      - If args.pageSize is provided, it should be a positive integer

    Postconditions:
      - Returns payments array with normalized StripePayment objects
      - All currency codes in returned payments are lowercase ISO-4217
      - nextCursor is null if and only if hasMore is false
      - payments array is readonly
      - All payment raw fields contain the complete Stripe API response
      - occurredAt timestamp is derived from charge.created field

    Errors:
      - MissingConnectedAccount (ConfigurationError): Tenant does not have connected_account_id in signet vault
      - StripeAPIError (ExternalServiceError): Stripe API returns error response
      - InvalidCursor (ValidationError): Provided cursor is not a valid Stripe charge or payment intent ID
      - AuthenticationFailure (AuthenticationError): Connected account credentials are invalid or expired

    Side effects: Makes external API call to Stripe API with connected account context, Reads connected_account_id from signet vault for tenant
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['StripeCustomer', 'StripePayment', 'PaymentStatus', 'FetchStripeCustomersArgs', 'FetchStripeCustomersResult', 'FetchStripePaymentsArgs', 'FetchStripePaymentsResult', 'StripeImporter', 'fetchCustomers', 'ConfigurationError', 'ExternalServiceError', 'ValidationError', 'AuthenticationError', 'fetchPayments']
