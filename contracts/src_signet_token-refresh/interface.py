# === OAuth Token Refresh Manager (src_signet_token-refresh) v1 ===
#  Dependencies: ../adapters/oauth/interface, ../domain/types, ./interface
# Generic OAuth token-refresh helper that proactively refreshes access tokens when they are within a configurable window of expiry (default 5 minutes). Works for any vendor whose credentials are stored in the Signet vault under the keys 'oauth_access_token' and 'oauth_refresh_token'. Handles both vendors that rotate refresh tokens on use (e.g., Google) and those that don't (e.g., Intuit). Always overwrites refresh token if the refresh response includes a new one.

# Module invariants:
#   - DEFAULT_REFRESH_WINDOW_MS = 300000 (5 minutes in milliseconds)
#   - Access tokens are always stored under key 'oauth_access_token'
#   - Refresh tokens are always stored under key 'oauth_refresh_token'
#   - Refresh occurs when time-to-expiry < refreshIfWithinMs
#   - If access token has no expiresAt, no refresh is triggered
#   - Refresh token is only updated if the OAuth provider returns a new one

class EnsureFreshTokenArgs:
    """Arguments for ensuring a fresh access token"""
    tenantId: TenantId                       # required, The tenant identifier
    vendor: string                           # required, The OAuth vendor name
    signet: SignetClient                     # required, Client for accessing the Signet vault
    oauthProvider: OauthProvider             # required, OAuth provider for refreshing tokens
    refreshIfWithinMs: number = 300000       # optional, Milliseconds before expiry to trigger refresh

class MissingCredentialError:
    """Error raised when a required OAuth credential is missing from the Signet vault"""
    vendor: string                           # required, The vendor for which the credential is missing
    key: string                              # required, The credential key that is missing
    name: string                             # required, Error name, always 'MissingCredentialError'
    message: string                          # required, Error message in format 'signet vault missing {vendor}.{key}'

TenantId = primitive  # Tenant identifier type (imported from domain types)

class SignetClient:
    """Interface for Signet vault operations (imported)"""
    pass

class OauthProvider:
    """Interface for OAuth provider operations (imported)"""
    pass

async def ensureFreshAccessToken(
    args: EnsureFreshTokenArgs,
) -> string:
    """
    Ensures the OAuth access token is fresh by checking expiry and refreshing if needed. Returns a valid access token, either the existing one if still fresh or a newly refreshed one. Refreshes proactively when the token is within refreshIfWithinMs of expiry (default 5 minutes). Stores refreshed tokens back in the Signet vault.

    Preconditions:
      - args.tenantId must be a valid TenantId
      - args.vendor must be a non-empty string
      - args.signet must be a valid SignetClient instance
      - args.oauthProvider must be a valid OauthProvider instance
      - args.refreshIfWithinMs (if provided) should be a positive number

    Postconditions:
      - Returns a valid access token string
      - If refresh occurred, new access token is stored in vault at key 'oauth_access_token'
      - If refresh occurred and new refresh token provided, it is stored in vault at key 'oauth_refresh_token'
      - Returned token is guaranteed to be valid for at least refreshIfWithinMs milliseconds (unless expiresAt is null)

    Errors:
      - missing_access_token (MissingCredentialError): oauth_access_token credential not found in Signet vault for the given tenant and vendor
          vendor: args.vendor
          key: oauth_access_token
      - missing_refresh_token (MissingCredentialError): Token needs refresh but oauth_refresh_token credential not found in Signet vault
          vendor: args.vendor
          key: oauth_refresh_token
      - oauth_refresh_failure (OauthProviderError): OAuth provider fails to refresh the access token
      - vault_write_failure (SignetError): Signet vault fails to store the refreshed tokens

    Side effects: Reads oauth_access_token from Signet vault, Conditionally reads oauth_refresh_token from Signet vault, Conditionally calls OAuth provider to refresh access token, Conditionally writes new oauth_access_token to Signet vault, Conditionally writes new oauth_refresh_token to Signet vault
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['EnsureFreshTokenArgs', 'MissingCredentialError', 'SignetClient', 'OauthProvider', 'ensureFreshAccessToken', 'OauthProviderError', 'SignetError']
