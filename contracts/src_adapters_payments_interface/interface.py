# === Payments Adapter Interface (src_adapters_payments_interface) v1 ===
# Interface definitions for payment provider adapters. Defines the contract for creating and managing connected accounts (Stripe Connect Express in v0, with potential for Square/Helcim in v1.5+). Supports creating connected accounts for tenants, generating onboarding links for KYC, and retrieving account status. Reeve never holds funds; the operator is the merchant of record.

# Module invariants:
#   - Reeve never holds funds - operator is merchant of record
#   - v0 implementation uses Stripe Connect Express exclusively
#   - Country defaults to 'US' when not specified
#   - Connected account IDs follow acct_* format (Stripe convention)
#   - Onboarding links are time-limited and expire
#   - Account must complete KYC before chargesEnabled and payoutsEnabled are true

class CreateConnectedAccountArgs:
    """Arguments for creating a new connected payment account"""
    email: string                            # required, Email address for the connected account
    country: string = US                     # optional, ISO-3166-1 alpha-2 country code; defaults to 'US'

class ConnectedAccountSummary:
    """Summary of a connected payment account's status and capabilities"""
    id: string                               # required, Connected account identifier (acct_* format)
    email: string | null                     # required, Email associated with the account
    chargesEnabled: boolean                  # required, Whether the account can accept charges
    payoutsEnabled: boolean                  # required, Whether the account can receive payouts
    detailsSubmitted: boolean                # required, Whether account details have been submitted
    requirementsCurrentlyDue: readonly string[] # required, List of outstanding requirements that must be satisfied

class OnboardingLink:
    """A time-limited URL for Stripe-hosted KYC onboarding"""
    url: string                              # required, The onboarding URL
    expiresAt: Date                          # required, When the link expires

class CreateOnboardingLinkArgs:
    """Arguments for creating an onboarding link"""
    connectedAccountId: string               # required, The connected account to generate onboarding for
    refreshUrl: string                       # required, URL to redirect to if onboarding needs to be restarted
    returnUrl: string                        # required, URL to redirect to after onboarding completion

class PaymentsConnect:
    """Interface for payment provider connected account operations"""
    pass

async def createConnectedAccount(
    args: CreateConnectedAccountArgs,
) -> Promise<ConnectedAccountSummary>:
    """
    Creates a new connected account for a tenant. Returns account summary with initial status. Used during tenant onboarding to establish payment processing capability.

    Preconditions:
      - args.email must be a valid email address
      - args.country (if provided) must be a valid ISO-3166-1 alpha-2 country code

    Postconditions:
      - Returns ConnectedAccountSummary with unique account ID
      - Account is created in the payment provider's system
      - Initially chargesEnabled and payoutsEnabled will likely be false pending KYC

    Errors:
      - InvalidEmail (ValidationError): Email format is invalid or already in use
      - InvalidCountry (ValidationError): Country code is not supported by payment provider
      - ProviderError (ExternalServiceError): Payment provider API returns an error

    Side effects: Creates a connected account in the payment provider (Stripe Connect), May send email to the account holder
    Idempotent: no
    """
    ...

async def retrieveAccount(
    connectedAccountId: string,
) -> Promise<ConnectedAccountSummary>:
    """
    Retrieves the current status of a connected account. Returns account capabilities and outstanding requirements. Used to check if account is ready for charges/payouts.

    Preconditions:
      - connectedAccountId must be a valid account identifier (acct_* format)

    Postconditions:
      - Returns current state of the connected account
      - chargesEnabled reflects whether account can accept payments
      - payoutsEnabled reflects whether account can receive payouts
      - requirementsCurrentlyDue contains list of outstanding KYC/verification items

    Errors:
      - AccountNotFound (NotFoundError): Connected account ID does not exist
      - ProviderError (ExternalServiceError): Payment provider API returns an error

    Side effects: none
    Idempotent: yes
    """
    ...

async def createOnboardingLink(
    args: CreateOnboardingLinkArgs,
) -> Promise<OnboardingLink>:
    """
    Generates a time-limited URL for Stripe-hosted KYC onboarding walkthrough. Tenant uses this link to complete identity verification and enable payment processing.

    Preconditions:
      - args.connectedAccountId must be a valid existing account
      - args.refreshUrl must be a valid URL
      - args.returnUrl must be a valid URL

    Postconditions:
      - Returns a valid onboarding URL that expires at the specified time
      - URL is hosted by the payment provider (Stripe)
      - Accessing URL starts the KYC onboarding flow

    Errors:
      - AccountNotFound (NotFoundError): Connected account ID does not exist
      - InvalidUrl (ValidationError): refreshUrl or returnUrl is not a valid URL
      - ProviderError (ExternalServiceError): Payment provider API returns an error

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['CreateConnectedAccountArgs', 'ConnectedAccountSummary', 'OnboardingLink', 'CreateOnboardingLinkArgs', 'PaymentsConnect', 'createConnectedAccount', 'ValidationError', 'ExternalServiceError', 'retrieveAccount', 'NotFoundError', 'createOnboardingLink']
