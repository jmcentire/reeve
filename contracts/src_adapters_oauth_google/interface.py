# === Google OAuth 2.0 Provider (src_adapters_oauth_google) v1 ===
#  Dependencies: ./interface.js
# Google OAuth 2.0 provider implementation with calendar and Gmail scopes. Handles authorization URL generation, authorization code exchange for tokens, and refresh token operations. Uses offline access mode to obtain refresh tokens and forces consent prompt for explicit scope grants.

# Module invariants:
#   - AUTH_URL is always 'https://accounts.google.com/o/oauth2/v2/auth'
#   - TOKEN_URL is always 'https://oauth2.googleapis.com/token'
#   - DEFAULT_SCOPES includes calendar.events, calendar.readonly, gmail.send, gmail.readonly, openid, email
#   - vendor field is always 'google'
#   - Authorization URLs always include access_type=offline and prompt=consent for refresh token and explicit consent
#   - All token requests use application/x-www-form-urlencoded content type
#   - TokenSet.extra is always an empty object {}

class TokenResponse:
    """Raw OAuth token response from Google's token endpoint"""
    access_token: string = None              # optional, OAuth access token
    refresh_token: string = None             # optional, OAuth refresh token for obtaining new access tokens
    expires_in: number = None                # optional, Token lifetime in seconds
    scope: string = None                     # optional, Granted scopes (space-delimited)
    token_type: string = None                # optional, Token type (usually 'Bearer')
    id_token: string = None                  # optional, OpenID Connect ID token

class GoogleOauthConfig:
    """Configuration for Google OAuth provider"""
    clientId: string                         # required, Google OAuth client ID
    clientSecret: string                     # required, Google OAuth client secret
    scopes: Array<string> = None             # optional, OAuth scopes to request (defaults to calendar, gmail, openid, email)
    fetchImpl: typeof fetch = None           # optional, Override fetch implementation (for testing)

class GoogleOauthProvider:
    """Google OAuth 2.0 provider implementing the OauthProvider interface"""
    vendor: string                           # required, Always 'google'
    config: GoogleOauthConfig                # required, Provider configuration
    fetchImpl: typeof fetch                  # required, Fetch implementation (defaults to global fetch)

class BuildAuthUrlArgs:
    """Arguments for building authorization URL"""
    redirectUri: string                      # required, OAuth redirect URI
    state: string                            # required, CSRF protection state parameter

class ExchangeCodeArgs:
    """Arguments for exchanging authorization code for tokens"""
    code: string                             # required, Authorization code from OAuth callback
    redirectUri: string                      # required, OAuth redirect URI (must match auth request)

class TokenSet:
    """Normalized OAuth token set returned by provider"""
    accessToken: string                      # required, OAuth access token
    refreshToken: string | null              # required, OAuth refresh token or null
    expiresAt: Date | null                   # required, Token expiration timestamp or null
    scope: string                            # required, Granted scopes
    tokenType: string                        # required, Token type
    idToken: string | null                   # required, OpenID Connect ID token or null
    extra: object                            # required, Additional provider-specific data

def GoogleOauthProvider.constructor(
    config: GoogleOauthConfig,
) -> GoogleOauthProvider:
    """
    Initializes Google OAuth provider with client credentials and configuration. Sets fetchImpl to provided implementation or defaults to global fetch.

    Preconditions:
      - config.clientId must be provided
      - config.clientSecret must be provided

    Postconditions:
      - vendor field is set to 'google'
      - fetchImpl is set to config.fetchImpl or global fetch

    Side effects: none
    Idempotent: no
    """
    ...

def GoogleOauthProvider.buildAuthUrl(
    args: BuildAuthUrlArgs,
) -> string:
    """
    Builds Google OAuth 2.0 authorization URL with required parameters including offline access and consent prompt. Uses configured scopes or default calendar/gmail scopes.

    Preconditions:
      - args.redirectUri must be a valid URI
      - args.state must be provided for CSRF protection

    Postconditions:
      - Returns URL string starting with https://accounts.google.com/o/oauth2/v2/auth
      - URL includes client_id, redirect_uri, response_type=code, scope, state, access_type=offline, prompt=consent, include_granted_scopes=true

    Side effects: none
    Idempotent: no
    """
    ...

async def GoogleOauthProvider.exchangeCodeForTokens(
    args: ExchangeCodeArgs,
) -> Promise<TokenSet>:
    """
    Exchanges authorization code for access and refresh tokens by POSTing to Google's token endpoint with grant_type=authorization_code.

    Preconditions:
      - args.code must be a valid authorization code
      - args.redirectUri must match the URI used in buildAuthUrl

    Postconditions:
      - Returns TokenSet with accessToken populated
      - refreshToken is populated or null
      - expiresAt is calculated from expires_in or null
      - scope contains granted scopes
      - tokenType defaults to 'Bearer' if not provided
      - idToken is populated or null
      - extra is empty object

    Errors:
      - token_exchange_failed (Error): HTTP response status is not ok (2xx)
          message: google token exchange failed: {status} {response_body}

    Side effects: Makes network POST request to https://oauth2.googleapis.com/token
    Idempotent: no
    """
    ...

async def GoogleOauthProvider.refreshAccessToken(
    refreshToken: string,
) -> Promise<TokenSet>:
    """
    Refreshes access token using a refresh token by POSTing to Google's token endpoint with grant_type=refresh_token.

    Preconditions:
      - refreshToken must be a valid refresh token obtained from previous authorization

    Postconditions:
      - Returns TokenSet with new accessToken
      - refreshToken may be null (Google may or may not return new refresh token)
      - expiresAt is calculated from expires_in or null
      - scope contains granted scopes
      - tokenType defaults to 'Bearer' if not provided
      - idToken may be populated or null
      - extra is empty object

    Errors:
      - token_refresh_failed (Error): HTTP response status is not ok (2xx) - invalid or expired refresh token
          message: google token exchange failed: {status} {response_body}

    Side effects: Makes network POST request to https://oauth2.googleapis.com/token
    Idempotent: no
    """
    ...

async def GoogleOauthProvider.postTokenRequest(
    body: URLSearchParams,
) -> Promise<TokenSet>:
    """
    Private helper that POSTs token request to Google OAuth endpoint and transforms response into normalized TokenSet. Handles error responses and missing optional fields.

    Preconditions:
      - body must contain required OAuth parameters (grant_type, client_id, client_secret, etc.)

    Postconditions:
      - Returns normalized TokenSet with all fields populated (using defaults for missing optional fields)
      - accessToken defaults to empty string if missing
      - refreshToken is null if not present in response
      - expiresAt is calculated as Date.now() + expires_in * 1000 or null
      - scope defaults to empty string if missing
      - tokenType defaults to 'Bearer' if missing
      - idToken is null if not present
      - extra is always empty object

    Errors:
      - http_error (Error): Response status is not ok (2xx)
          message: google token exchange failed: {status} {response_text}

    Side effects: Makes network POST request to https://oauth2.googleapis.com/token
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['TokenResponse', 'GoogleOauthConfig', 'GoogleOauthProvider', 'BuildAuthUrlArgs', 'ExchangeCodeArgs', 'TokenSet', 'Error']
