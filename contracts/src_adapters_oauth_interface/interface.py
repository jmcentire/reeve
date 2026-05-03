# === OAuth Provider Interface (src_adapters_oauth_interface) v1 ===
# Defines the interface contract for OAuth provider implementations. Each vendor (Google, Intuit, etc.) implements this interface. Domain code never imports vendor-specific OAuth logic—only the adapter does. Provides type definitions for token sets, authentication URL building, code exchange, and token refresh operations.

# Module invariants:
#   - All TokenSet instances must have a non-empty accessToken
#   - BuildAuthUrlArgs.state must be cryptographically random for security
#   - ExchangeCodeArgs.redirectUri must match the URI used in buildAuthUrl
#   - OauthProvider.vendor identifies the specific OAuth provider implementation

class TokenSet:
    """Represents an OAuth token set returned by a provider, including access token, refresh token, expiration, and vendor-specific extras."""
    accessToken: string                      # required, The OAuth access token
    refreshToken: string | null              # required, The refresh token, if provided by the OAuth provider
    expiresAt: Date | null                   # required, Expiration timestamp for the access token
    scope: string                            # required, OAuth scopes granted
    tokenType: string                        # required, Token type, typically 'Bearer'
    idToken: string | null                   # required, OpenID Connect ID token, if applicable
    extra: Record<string, string>            # required, Vendor-specific extras (e.g., Intuit realmId)

class BuildAuthUrlArgs:
    """Arguments for building an OAuth authorization URL."""
    state: string                            # required, CSRF protection state parameter
    redirectUri: string                      # required, OAuth callback redirect URI

class ExchangeCodeArgs:
    """Arguments for exchanging an authorization code for tokens."""
    code: string                             # required, Authorization code from OAuth callback
    redirectUri: string                      # required, Redirect URI used in the authorization request
    callbackParams: Record<string, string> = None # optional, Additional callback query params (e.g., realmId for Intuit)

class OauthProvider:
    """Interface contract for OAuth provider implementations. Each vendor implements this interface to provide OAuth flows."""
    vendor: string                           # required, OAuth vendor identifier (e.g., 'google', 'intuit')

def buildAuthUrl(
    args: BuildAuthUrlArgs,
) -> string:
    """
    Constructs the OAuth authorization URL for initiating the OAuth flow. The URL directs the user to the provider's authorization page.

    Preconditions:
      - args.state must be a non-empty string for CSRF protection
      - args.redirectUri must be a valid URI matching the registered OAuth redirect URI

    Postconditions:
      - Returns a valid OAuth authorization URL as a string
      - URL contains state and redirect_uri parameters

    Side effects: none
    Idempotent: yes
    """
    ...

async def exchangeCodeForTokens(
    args: ExchangeCodeArgs,
) -> Promise<TokenSet>:
    """
    Exchanges an authorization code for OAuth tokens. Makes a network call to the OAuth provider's token endpoint.

    Preconditions:
      - args.code must be a valid authorization code from the OAuth callback
      - args.redirectUri must match the URI used in the authorization request
      - Authorization code must not be expired

    Postconditions:
      - Returns a TokenSet containing access token and optional refresh token
      - TokenSet.accessToken is non-empty
      - TokenSet.scope reflects the granted permissions

    Errors:
      - InvalidCode (OAuthError): Authorization code is invalid or expired
      - NetworkError (NetworkError): Network request to OAuth provider fails
      - InvalidGrant (OAuthError): OAuth provider rejects the authorization grant

    Side effects: Makes HTTP POST request to OAuth provider's token endpoint
    Idempotent: no
    """
    ...

async def refreshAccessToken(
    refreshToken: string,
) -> Promise<TokenSet>:
    """
    Refreshes an expired access token using a refresh token. Makes a network call to the OAuth provider's token endpoint.

    Preconditions:
      - refreshToken must be a valid, non-expired refresh token
      - OAuth provider must support refresh token flow

    Postconditions:
      - Returns a new TokenSet with a fresh access token
      - TokenSet.accessToken is non-empty
      - May return a new refresh token (depending on provider)

    Errors:
      - InvalidRefreshToken (OAuthError): Refresh token is invalid or expired
      - NetworkError (NetworkError): Network request to OAuth provider fails
      - TokenRevoked (OAuthError): Refresh token has been revoked by the provider or user

    Side effects: Makes HTTP POST request to OAuth provider's token endpoint
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['TokenSet', 'BuildAuthUrlArgs', 'ExchangeCodeArgs', 'OauthProvider', 'buildAuthUrl', 'exchangeCodeForTokens', 'OAuthError', 'NetworkError', 'refreshAccessToken']
