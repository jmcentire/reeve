# === Stripe Connect Express Adapter (src_adapters_payments_stripe-connect) v1 ===
#  Dependencies: stripe, ./interface.js
# Adapter for Stripe Connect Express accounts. Isolates Stripe SDK dependency from domain code. Handles creation of connected accounts (Express type), retrieval of account status, and generation of onboarding links. Supports both production (sk_live_*) and test (sk_test_*) API keys through the same code path.

# Module invariants:
#   - All created accounts are of type 'express'
#   - All created accounts request card_payments and transfers capabilities
#   - Default country is 'US' when not specified
#   - Default API version is '2025-09-30.clover'
#   - Onboarding links have type 'account_onboarding'
#   - Unix timestamps are converted to milliseconds for Date objects (multiply by 1000)

class StripeConnectAdapterConfig:
    """Configuration for initializing the Stripe Connect adapter"""
    secretKey: string                        # required, Stripe API secret key (sk_live_*, sk_test_*, or rk_*)
    apiVersion: Stripe.LatestApiVersion = 2025-09-30.clover # optional, Stripe API version to use

class StripeConnectAdapter:
    """Main adapter class implementing PaymentsConnect interface for Stripe Connect Express"""
    client: Stripe                           # required, Private Stripe SDK client instance

def StripeConnectAdapter.constructor(
    config: StripeConnectAdapterConfig,
) -> StripeConnectAdapter:
    """
    Initializes the Stripe Connect adapter with API credentials. Creates a Stripe client with the provided secret key and API version (defaults to '2025-09-30.clover').

    Preconditions:
      - config.secretKey must be a valid Stripe API key

    Postconditions:
      - this.client is initialized with the provided secretKey
      - this.client uses apiVersion from config or defaults to '2025-09-30.clover'

    Side effects: Creates a Stripe SDK client instance
    Idempotent: no
    """
    ...

async def StripeConnectAdapter.createConnectedAccount(
    args: CreateConnectedAccountArgs,
) -> Promise<ConnectedAccountSummary>:
    """
    Creates a new Stripe Connect Express account with card_payments and transfers capabilities. Country defaults to 'US' if not provided.

    Preconditions:
      - args.email must be provided
      - Stripe client must be initialized

    Postconditions:
      - Returns ConnectedAccountSummary with account ID and status
      - Created account is of type 'express'
      - Created account has card_payments and transfers capabilities requested

    Errors:
      - StripeAPIError (Stripe.errors.StripeError): Stripe API call fails (invalid email, API key error, network error)

    Side effects: Creates a new Stripe Connect account via API call
    Idempotent: no
    """
    ...

async def StripeConnectAdapter.retrieveAccount(
    connectedAccountId: string,
) -> Promise<ConnectedAccountSummary>:
    """
    Retrieves the current state of a Stripe Connect account by ID and returns a summary of its status.

    Preconditions:
      - connectedAccountId must be a valid Stripe account ID
      - Stripe client must be initialized

    Postconditions:
      - Returns ConnectedAccountSummary with current account status

    Errors:
      - StripeAPIError (Stripe.errors.StripeError): Stripe API call fails (account not found, permission error, network error)

    Side effects: Fetches account data from Stripe API
    Idempotent: no
    """
    ...

async def StripeConnectAdapter.createOnboardingLink(
    args: { connectedAccountId: string; refreshUrl: string; returnUrl: string },
) -> Promise<OnboardingLink>:
    """
    Generates a time-limited onboarding link for a connected account. The link allows the account owner to complete Stripe Connect onboarding. Converts Unix timestamp to JavaScript Date object.

    Preconditions:
      - args.connectedAccountId must be a valid Stripe account ID
      - args.refreshUrl must be provided
      - args.returnUrl must be provided
      - Stripe client must be initialized

    Postconditions:
      - Returns OnboardingLink with URL and expiration timestamp
      - expiresAt is converted from Unix timestamp (seconds) to Date object (milliseconds)

    Errors:
      - StripeAPIError (Stripe.errors.StripeError): Stripe API call fails (invalid account ID, invalid URLs, network error)

    Side effects: Creates an account link via Stripe API
    Idempotent: no
    """
    ...

def toSummary(
    account: Stripe.Account,
) -> ConnectedAccountSummary:
    """
    Transforms a Stripe Account object into a ConnectedAccountSummary with null-coalescing for optional fields. Provides defaults: false for boolean flags, empty array for requirements.

    Preconditions:
      - account.id must be present

    Postconditions:
      - Returns ConnectedAccountSummary with all required fields populated
      - chargesEnabled defaults to false if account.charges_enabled is null/undefined
      - payoutsEnabled defaults to false if account.payouts_enabled is null/undefined
      - detailsSubmitted defaults to false if account.details_submitted is null/undefined
      - requirementsCurrentlyDue defaults to empty array if account.requirements?.currently_due is null/undefined

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['StripeConnectAdapterConfig', 'StripeConnectAdapter', 'toSummary']
