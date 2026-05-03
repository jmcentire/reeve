# === Session Cookie Management (src_web_auth_cookies) v1 ===
#  Dependencies: hono, hono/cookie
# Session-cookie helpers for managing authentication tokens. The cookie value is the random session token itself (256 bits of entropy). It is HttpOnly + SameSite=Lax always, and Secure when not in development. No additional cookie signing is needed because the token is already unguessable; tampering with the cookie just produces a token whose hash matches no row.

# Module invariants:
#   - SESSION_COOKIE_NAME is always 'reeve_session'
#   - Cookies are always set with httpOnly=true
#   - Cookies are always set with sameSite='Lax'
#   - Cookies are always set with path='/'
#   - Token has 256 bits of entropy (per module comment)
#   - No cookie signing is used; token unguessability provides security

class SessionCookieOptions:
    """Configuration options for setting session cookies"""
    secure: boolean                          # required, Whether the cookie should have the Secure flag (true for production, false for development)
    maxAgeMs: number                         # required, Maximum age of the cookie in milliseconds

class Context:
    """Hono web framework context object"""
    pass

def setSessionCookie(
    c: Context,
    token: string,
    options: SessionCookieOptions,
) -> void:
    """
    Sets the session cookie with the provided token and security options. Always sets httpOnly=true and sameSite=Lax, with configurable secure flag and maxAge.

    Preconditions:
      - c is a valid Hono Context object
      - token is a non-empty string
      - options.maxAgeMs is a positive number

    Postconditions:
      - Cookie 'reeve_session' is set in the response with value=token
      - Cookie has httpOnly=true
      - Cookie has sameSite='Lax'
      - Cookie has path='/'
      - Cookie secure flag matches options.secure
      - Cookie maxAge is floor(options.maxAgeMs / 1000) seconds

    Side effects: Modifies HTTP response headers to set cookie
    Idempotent: no
    """
    ...

def clearSessionCookie(
    c: Context,
    secure: boolean,
) -> void:
    """
    Deletes the session cookie by removing it from the client. Uses the same security settings as when the cookie was set.

    Preconditions:
      - c is a valid Hono Context object

    Postconditions:
      - Cookie 'reeve_session' is deleted from the client
      - Deletion uses httpOnly=true, sameSite='Lax', path='/', and secure flag matching the input parameter

    Side effects: Modifies HTTP response headers to delete cookie
    Idempotent: no
    """
    ...

def readSessionCookie(
    c: Context,
) -> string | undefined:
    """
    Reads the session cookie value from the request. Returns the token string if present, or undefined if the cookie does not exist.

    Preconditions:
      - c is a valid Hono Context object

    Postconditions:
      - Returns the value of 'reeve_session' cookie if present
      - Returns undefined if cookie is not present

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['SessionCookieOptions', 'Context', 'setSessionCookie', 'clearSessionCookie', 'readSessionCookie']
