# === Intuit OAuth Provider (src_adapters_oauth_intuit) v1 ===
#  Dependencies: ./interface.js
# OAuth 2.0 provider adapter for Intuit QuickBooks Online. Handles authorization URL generation, OAuth code exchange, and token refresh using HTTP Basic authentication. Captures QuickBooks realmId (company ID) from callback parameters for storage alongside tokens.

# Module invariants:
#   - AUTH_URL = 'https://appcenter.intuit.com/connect/oauth2'
#   - TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer'
#   - DEFAULT_SCOPES = ['com.intuit.quickbooks.accounting', 'openid', 'email']
#   - vendor field is always 'intuit'
#   - Token requests always use HTTP Basic authentication with clientId:clientSecret
#   - realmId is NOT returned in token response; must be captured from callback params

class TokenResponse:
    """Raw token response from Intuit OAuth API endpoint"""
    access_token: string = None              # optional, OAuth access token
    refresh_token: string = None             # optional, OAuth refresh token
    expires_in: number = None                # optional, Token expiration in seconds
    x_refresh_token_expires_in: number = None # optional, Refresh token expiration in seconds
    scope: string = None                     # optional, Granted OAuth scopes
    token_type: string = None                # optional, Token type (typically Bearer)
    id_token: string = None                  # optional, OpenID Connect ID token

class IntuitOauthConfig:
    """Configuration for Intuit OAuth provider"""
    clientId: string                         # required, OAuth client ID from Intuit developer portal
    clientSecret: string                     # required, OAuth client secret from Intuit developer portal
    scopes: list[string] = None              # optional, OAuth scopes to request (defaults to QuickBooks accounting, openid, email)
    fetchImpl: function = None               # optional, Custom fetch implementation (defaults to global fetch)

class IntuitOauthProvider:
    """OAuth provider implementation for Intuit QuickBooks Online"""
    vendor: string                           # required, Always set to 'intuit'
    config: IntuitOauthConfig                # required, Provider configuration
    fetchImpl: function                      # required, Fetch implementation (from config or global)

class BuildAuthUrlArgs:
    """Arguments for building authorization URL (from interface.js)"""
    redirectUri: string                      # required, OAuth redirect URI
    state: string                            # required, OAuth state parameter for CSRF protection

class ExchangeCodeArgs:
    """Arguments for exchanging authorization code for tokens (from interface.js)"""
    code: string                             # required, Authorization code from OAuth callback
    redirectUri: string                      # required, Must match the redirect URI used in authorization request
    callbackParams: object = None            # optional, Additional callback parameters (may contain realmId for QuickBooks)

class TokenSet:
    """Normalized token response (from interface.js)"""
    accessToken: string                      # required, OAuth access token
    refreshToken: string|null                # required, OAuth refresh token or null
    expiresAt: Date|null                     # required, Token expiration timestamp or null
    scope: string                            # required, Granted scopes
    tokenType: string                        # required, Token type
    idToken: string|null                     # required, OpenID Connect ID token or null
    extra: object                            # required, Additional provider-specific data (may contain realmId)

def IntuitOauthProvider.constructor(
    config: IntuitOauthConfig,
) -> IntuitOauthProvider:
    """
    Initializes the Intuit OAuth provider with configuration. Sets vendor to 'intuit' and uses provided fetch implementation or falls back to global fetch.

    Preconditions:
      - config.clientId must be provided
      - config.clientSecret must be provided

    Postconditions:
      - this.vendor === 'intuit'
      - this.config === config
      - this.fetchImpl is set to config.fetchImpl or global fetch

    Side effects: Initializes instance properties
    Idempotent: no
    """
    ...

def IntuitOauthProvider.buildAuthUrl(
    args: BuildAuthUrlArgs,
) -> string:
    """
    Constructs the OAuth authorization URL for Intuit with client_id, redirect_uri, response_type=code, scopes, and state parameters.

    Preconditions:
      - args.redirectUri must be provided
      - args.state must be provided

    Postconditions:
      - Returns URL starting with 'https://appcenter.intuit.com/connect/oauth2'
      - URL contains client_id, redirect_uri, response_type=code, scope, and state query parameters
      - Scopes default to ['com.intuit.quickbooks.accounting', 'openid', 'email'] if not configured

    Side effects: none
    Idempotent: no
    """
    ...

async def IntuitOauthProvider.exchangeCodeForTokens(
    args: ExchangeCodeArgs,
) -> TokenSet:
    """
    Exchanges an authorization code for OAuth tokens. If callbackParams contains realmId (QuickBooks company ID), it is captured and added to the TokenSet.extra field.

    Preconditions:
      - args.code must be a valid authorization code
      - args.redirectUri must match the URI used in buildAuthUrl

    Postconditions:
      - Returns TokenSet with accessToken, refreshToken, expiresAt, scope, tokenType, idToken
      - If args.callbackParams.realmId exists, it is included in TokenSet.extra.realmId
      - expiresAt is calculated as current time + expires_in seconds if provided in response

    Errors:
      - TokenExchangeFailed (Error): HTTP response is not ok (status not 2xx)
          message: intuit token exchange failed: {status} {response_text}
      - NetworkError (Error): Network request fails

    Side effects: Makes HTTP POST request to Intuit token endpoint
    Idempotent: no
    """
    ...

async def IntuitOauthProvider.refreshAccessToken(
    refreshToken: string,
) -> TokenSet:
    """
    Refreshes an access token using a refresh token. Calls the token endpoint with grant_type=refresh_token.

    Preconditions:
      - refreshToken must be a valid, non-expired refresh token

    Postconditions:
      - Returns new TokenSet with refreshed access token
      - May include new refresh token depending on Intuit API behavior

    Errors:
      - TokenExchangeFailed (Error): HTTP response is not ok (status not 2xx)
          message: intuit token exchange failed: {status} {response_text}
      - NetworkError (Error): Network request fails

    Side effects: Makes HTTP POST request to Intuit token endpoint
    Idempotent: no
    """
    ...

async def IntuitOauthProvider.postTokenRequest(
    body: URLSearchParams,
) -> TokenSet:
    """
    Private method that executes the token exchange HTTP request with HTTP Basic authentication. Parses the response and converts to normalized TokenSet format.

    Preconditions:
      - body must contain valid grant_type parameter
      - config.clientId and config.clientSecret must be set

    Postconditions:
      - Returns TokenSet with all fields populated (using defaults where API doesn't provide values)
      - accessToken defaults to empty string if not in response
      - refreshToken is null if not in response
      - tokenType defaults to 'Bearer' if not in response
      - expiresAt is null if expires_in not in response
      - extra is always an empty object

    Errors:
      - TokenExchangeFailed (Error): HTTP response status is not ok
          message: intuit token exchange failed: {status} {response_text}
      - NetworkError (Error): Network request fails
      - JSONParseError (Error): Response body is not valid JSON

    Side effects: Makes HTTP POST request with Basic authentication
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['TokenResponse', 'IntuitOauthConfig', 'IntuitOauthProvider', 'BuildAuthUrlArgs', 'ExchangeCodeArgs', 'TokenSet', 'Error']
