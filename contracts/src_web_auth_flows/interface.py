# === Web Auth Flows (src_web_auth_flows) v1 ===
#  Dependencies: ../../adapters/email/interface, ../../domain/types, ../../observability/logger, ../../persistence/auth-events, ../../persistence/magic-links, ../../persistence/operators, ../../persistence/sessions, ../../persistence/tenants, ../../persistence/auth-pool
# High-level authentication flows orchestrating magic-link-based signup and login with email-enumeration resistance. Routes call these flows; they coordinate persistence (auth-events, magic-links, operators, sessions, tenants) and email sending. Returns constant-shaped responses regardless of email existence to prevent user enumeration.

# Module invariants:
#   - Email enumeration resistance: startLogin returns {accepted: true, emailSent: boolean} regardless of whether operator exists
#   - Magic links are NOT issued for unknown emails in startLogin (prevents phantom rows)
#   - All auth events are logged to auth_events table for audit trail
#   - Email send failures are swallowed in issueAndSend to prevent timing leaks
#   - Default timezone is 'America/Chicago' if not provided in signup payload
#   - Default sender address is 'Reeve <hello@reeve.tools>' if not configured
#   - Magic links expire in 15 minutes (documented in email templates)
#   - Signup flow handles race condition: if operator created between issuance and redemption, falls back to login
#   - finishLoginForOperator bypasses RLS by using auth pool to load tenant

class AuthFlowsConfig:
    """Configuration for creating AuthFlows instance"""
    emailSender: EmailSender                 # required, Email adapter interface for sending magic links
    baseUrl: string                          # required, Base URL for constructing verification links
    magicLinkSenderAddress: string = Reeve <hello@reeve.tools> # optional, From address for magic link emails

class SignupPayload:
    """User-provided data for signup flow"""
    businessName: string                     # required, Name of the tenant business
    displayName: string                      # required, Display name for the operator
    timezone: string = None                  # optional, Timezone for the tenant

class VerifyResult:
    """Successful token verification outcome"""
    session: CreatedSession                  # required, Newly created session
    operator: Operator                       # required, Authenticated operator
    tenant: Tenant                           # required, Tenant the operator belongs to
    purpose: MagicLinkPurpose                # required, Whether this was signup or login

class AuthFlows:
    """Interface for authentication flow operations"""
    startSignup: function                    # required, Initiates signup flow by issuing magic link
    startLogin: function                     # required, Initiates login flow by issuing magic link for known operators
    verifyToken: function                    # required, Redeems magic link token and completes authentication
    logout: function                         # required, Revokes session

class MagicLinkBody:
    """Template data for rendering magic link emails"""
    token: string                            # required
    purpose: MagicLinkPurpose                # required
    recipientEmail: string                   # required
    verifyUrl: string                        # required

def renderMagicLinkText(
    body: MagicLinkBody,
) -> string:
    """
    Renders plain-text body for magic link email with expiration notice and verify URL

    Preconditions:
      - body.purpose must be 'signup' or 'login'

    Postconditions:
      - Returns newline-delimited text with verify URL
      - Includes '15 minutes' expiration notice
      - Action text depends on purpose: 'finish signing up' or 'sign in'

    Side effects: none
    Idempotent: no
    """
    ...

def renderMagicLinkHtml(
    body: MagicLinkBody,
) -> string:
    """
    Renders HTML body for magic link email with styled button and expiration notice

    Preconditions:
      - body.purpose must be 'signup' or 'login'

    Postconditions:
      - Returns complete HTML document with inline styles
      - Includes styled CTA button linking to verifyUrl
      - Action text depends on purpose: 'Finish signing up' or 'Sign in'

    Side effects: none
    Idempotent: no
    """
    ...

def createAuthFlows(
    config: AuthFlowsConfig,
) -> AuthFlows:
    """
    Factory function that creates AuthFlows instance with configured email sender and base URL

    Preconditions:
      - config.emailSender must implement EmailSender interface
      - config.baseUrl must be valid URL string

    Postconditions:
      - Returns object with startSignup, startLogin, verifyToken, logout methods
      - Captures config in closure for use by returned methods

    Side effects: none
    Idempotent: no
    """
    ...

async def startSignup(
    email: string,
    payload: SignupPayload,
    ipAddress: string | null = None,
) -> Promise<{accepted: true, emailSent: boolean}>:
    """
    Initiates signup flow by logging auth event, issuing magic link, and sending email. Always issues link even if operator exists (enumeration resistance).

    Preconditions:
      - payload.businessName must be non-empty string
      - payload.displayName must be non-empty string

    Postconditions:
      - Logs 'signup_started' auth event
      - Issues magic link with purpose='signup' and pendingSignupPayload
      - Returns {accepted: true, emailSent: true} on successful send
      - Returns {accepted: true, emailSent: false} if email send fails (error swallowed for timing-leak prevention)

    Side effects: Writes to auth_events table, Writes to magic_links table, Sends email via config.emailSender
    Idempotent: no
    """
    ...

async def startLogin(
    email: string,
    ipAddress: string | null = None,
) -> Promise<{accepted: true, emailSent: boolean}>:
    """
    Initiates login flow by looking up operator, logging auth event, and conditionally issuing magic link. Returns constant shape regardless of operator existence (enumeration resistance).

    Postconditions:
      - If operator not found: logs 'login_attempt_unknown_email', returns {accepted: true, emailSent: false}, does NOT issue magic link
      - If operator found: logs 'login_started', issues magic link with purpose='login', returns {accepted: true, emailSent: true/false} depending on send success

    Side effects: Reads from operators table, Writes to auth_events table, Conditionally writes to magic_links table, Conditionally sends email via config.emailSender
    Idempotent: no
    """
    ...

async def verifyToken(
    token: string,
    ipAddress: string | null = None,
    userAgent: string | null = None,
) -> Promise<VerifyResult | null>:
    """
    Redeems magic link token and completes signup or login by creating session and related entities. Returns null if token is invalid/expired or verification fails.

    Postconditions:
      - If token invalid/expired: logs 'verify_failed_invalid_or_expired', returns null
      - If purpose='signup': delegates to finishSignup
      - If purpose='login': delegates to finishLogin
      - On success: returns VerifyResult with session, operator, tenant, purpose

    Errors:
      - invalid_token (null return): token not found or expired

    Side effects: Reads and marks magic_links as redeemed, Writes to auth_events table, Conditionally creates tenant, operator, session
    Idempotent: no
    """
    ...

async def logout(
    sessionIdValue: SessionId,
) -> Promise<void>:
    """
    Revokes session and logs logout event

    Postconditions:
      - Session is revoked with reason='logout'
      - Logs 'logout' auth event with session_id in payload

    Side effects: Updates sessions table (marks revoked), Writes to auth_events table
    Idempotent: no
    """
    ...

async def sendMagicLink(
    email: string,
    token: string,
    purpose: MagicLinkPurpose,
) -> Promise<void>:
    """
    Internal: constructs verify URL and sends magic link email with text and HTML bodies

    Preconditions:
      - config.baseUrl must be set
      - config.emailSender must be available

    Postconditions:
      - Sends email with subject based on purpose
      - Email contains text and HTML bodies with verify URL
      - Verify URL is {baseUrl}/auth/verify?token={urlencoded token}

    Errors:
      - email_send_failure (Error (propagated to caller)): emailSender.send() throws

    Side effects: Sends email via config.emailSender
    Idempotent: no
    """
    ...

async def issueAndSend(
    args: IssueMagicLinkArgs & {recipientEmail: string},
) -> Promise<{accepted: true, emailSent: boolean}>:
    """
    Internal: issues magic link in DB then sends email. Swallows email send errors to prevent timing leaks; logs failure to auth_events instead.

    Postconditions:
      - Always issues magic link in DB
      - On email success: returns {accepted: true, emailSent: true}
      - On email failure: logs 'magic_link_email_failed', returns {accepted: true, emailSent: false}

    Side effects: Writes to magic_links table, Attempts to send email, On email error: logs to logger and writes to auth_events
    Idempotent: no
    """
    ...

async def finishSignup(
    link: MagicLink,
    ipAddress: string | null | undefined,
    userAgent: string | null | undefined,
) -> Promise<VerifyResult | null>:
    """
    Internal: completes signup flow by creating tenant, operator, and session. Handles race condition where operator already exists by falling back to login.

    Preconditions:
      - link.purpose === 'signup'
      - link.pendingSignupPayload must exist and be object

    Postconditions:
      - If payload missing/malformed: logs warning, returns null
      - If operator exists (race): delegates to finishLoginForOperator
      - Otherwise: creates tenant with businessName/timezone, creates operator with displayName/email, creates session, logs 'signup_completed', returns VerifyResult

    Errors:
      - missing_payload (null return): link.pendingSignupPayload is null or not object
      - malformed_payload (null return): businessName or displayName missing/wrong type

    Side effects: Reads from operators table, Conditionally creates tenant, operator, session, Writes to auth_events table, Logs warnings on payload issues
    Idempotent: no
    """
    ...

async def finishLogin(
    link: MagicLink,
    ipAddress: string | null | undefined,
    userAgent: string | null | undefined,
) -> Promise<VerifyResult | null>:
    """
    Internal: completes login flow by looking up operator and delegating to finishLoginForOperator. Returns null if operator not found.

    Preconditions:
      - link.purpose === 'login'

    Postconditions:
      - If operator not found: logs 'verify_login_unknown_email', returns null
      - Otherwise: delegates to finishLoginForOperator

    Errors:
      - operator_not_found (null return): lookupOperatorByEmail returns null

    Side effects: Reads from operators table, Conditionally writes to auth_events (if not found)
    Idempotent: no
    """
    ...

async def finishLoginForOperator(
    operator: Operator,
    email: string,
    ipAddress: string | null | undefined,
    userAgent: string | null | undefined,
) -> Promise<VerifyResult | null>:
    """
    Internal: completes login for known operator by loading tenant from auth pool, creating session, logging event, and returning VerifyResult. Returns null if tenant not found.

    Preconditions:
      - operator.tenantId must be valid

    Postconditions:
      - Loads tenant directly from tenants table via auth pool (bypasses RLS)
      - If tenant not found: logs error, returns null
      - Otherwise: creates session, logs 'login_completed', returns VerifyResult with purpose='login'

    Errors:
      - tenant_not_found (null return): operator.tenantId does not exist in tenants table

    Side effects: Reads from tenants table via auth pool, Creates session, Writes to auth_events table, Logs error if tenant missing
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['AuthFlowsConfig', 'SignupPayload', 'VerifyResult', 'AuthFlows', 'MagicLinkBody', 'renderMagicLinkText', 'renderMagicLinkHtml', 'createAuthFlows', 'startSignup', 'startLogin', 'verifyToken', 'null return', 'logout', 'sendMagicLink', 'Error (propagated to caller)', 'issueAndSend', 'finishSignup', 'finishLogin', 'finishLoginForOperator']
