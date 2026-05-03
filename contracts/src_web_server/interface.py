# === Web Server (src_web_server) v1 ===
#  Dependencies: @hono/node-server, hono, pg-boss, ../adapters/email/interface.js, ../adapters/email/resend.js, ../adapters/llm/anthropic.js, ../adapters/oauth/google.js, ../adapters/oauth/interface.js, ../adapters/oauth/intuit.js, ../adapters/payments/interface.js, ../adapters/payments/stripe-connect.js, ../adapters/telephony/interface.js, ../adapters/telephony/telnyx.js, ../agents/runtime.js, ../agents/onboarder.js, ../config/env.js, ../jobs/inbound-voice.js, ../jobs/pricing-bootstrap-from-onboarding.js, ../jobs/provision-tenant.js, ../observability/logger.js, ../observability/sentry.js, ../persistence/auth-pool.js, ../persistence/tenant-onboarding.js, ../persistence/tenants.js, ../signet/interface.js, ../signet/stub.js, ../storage/r2.js, ./admin/inject.js, ./auth/flows.js, ./auth/middleware.js, ./auth/oauth-routes.js, ./auth/routes.js, ./auth/stripe-routes.js, ./marketing/beta-interest.js, ./marketing/demo-chat.js, ./middleware/request-log.js, ./onboarding/routes.js, ./operator/chat.js, ./operator/customers.js, ./operator/review-queue.js, ./operator/roles.js, ./webhooks/telnyx.js, ../plugins/bootstrap.js
# HTTP server entry point for the Reeve application. Builds and configures a Hono web app with health checks, authentication, OAuth providers, onboarding, operator chat, webhooks, marketing endpoints, and admin injection routes. Initializes adapters for email, payments, telephony, storage, and LLM transport. Wires middleware for logging, session management, and error handling. Exports the configured app and starts the HTTP listener when run as main module.

# Module invariants:
#   - SESSION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000 (90 days in milliseconds)
#   - HEALTH_DB_TIMEOUT_MS = 1500 (database ping timeout)
#   - env is initialized at module level via loadEnv()
#   - initSentry(env) is called at module level before any request handling
#   - bootstrapFirstPartyPlugins() is awaited at module level before app is exported
#   - cachedPricingBoss is a module-level promise cache for PgBoss instance
#   - Admin inject routes are never registered in production (NODE_ENV === 'production')
#   - Error handler always returns 500 JSON response and captures to Sentry
#   - Root route (/) always redirects: unauthenticated → /login, incomplete onboarding → /onboarding, otherwise → /operator/review-queue

class BuildAppOptions:
    """Configuration options for buildApp. All fields are optional to allow test overrides and fallback to environment-based defaults."""
    emailSender: EmailSender = None          # optional, Email adapter for magic links; defaults to ResendEmailSender or noop
    baseUrl: string = None                   # optional, Base URL for magic links and callbacks; defaults to env.REEVE_BASE_URL
    secureCookies: boolean = None            # optional, Whether to set Secure flag on session cookies; defaults to true except in development
    authFlows: AuthFlows = None              # optional, Auth flow handlers; defaults to createAuthFlows result
    paymentsConnect: PaymentsConnect = None  # optional, Payments adapter for Stripe Connect; defaults to StripeConnectAdapter if env.STRIPE_REEVE_SECRET_KEY is set
    signet: SignetClient = None              # optional, Signet client for secure token operations; defaults to getSignet()
    oauthProviders: readonly OauthProvider[] = None # optional, OAuth providers for account linking; defaults to defaultOauthProviders(env)
    agentTransport: AgentTransport = None    # optional, LLM transport for agent runtime; defaults to AnthropicTransport or noop
    telephony: Telephony = None              # optional, Telephony adapter for voice webhooks; defaults to TelnyxAdapter if env.TELNYX_REEVE_API_KEY is set
    greetingProvider: VoicemailGreetingProvider = None # optional, Voicemail greeting provider; defaults to DefaultGreetingProvider
    storage: ObjectStorage = None            # optional, Object storage for recordings and exports; defaults to R2Storage if all R2_* env vars set
    pricingBootstrapEnqueue: PricingBootstrapEnqueue | undefined = None # optional, Pricing bootstrap job enqueue function; defaults to pg-boss in production or undefined otherwise
    betaInterestTenantId: string = None      # optional, Founder tenant ID for beta interest ingestion; defaults to env.REEVE_BETA_INTEREST_TENANT_ID
    demoChatTenantId: string = None          # optional, Demo tenant ID for public demo chat; defaults to env.REEVE_DEMO_CHAT_TENANT_ID
    demoChatTransport: AgentTransport = None # optional, Agent transport for demo chat; defaults to AnthropicTransport or undefined

def buildApp(
    options: BuildAppOptions = {},
) -> Hono:
    """
    Constructs and configures the Hono web application with all routes, middleware, adapters, and error handling. Registers health checks, auth routes, OAuth providers, onboarding, operator chat, marketing endpoints, and webhooks. Conditionally wires admin inject routes in non-production when ADMIN_INJECT_TOKEN is set.

    Preconditions:
      - loadEnv() has been called and env is initialized
      - initSentry(env) has been called
      - bootstrapFirstPartyPlugins() has completed (module-level await)

    Postconditions:
      - Returns a configured Hono app with all routes registered
      - Error handler captures exceptions to Sentry and returns 500 JSON response
      - Middleware stack includes requestLogMiddleware and sessionMiddleware
      - Admin inject routes are registered only when ADMIN_INJECT_TOKEN is set and NODE_ENV !== 'production'
      - OAuth routes are registered for each provider in oauthProviders
      - Demo chat routes are registered only when demoTenantId and demoTransport are both available
      - Telephony webhook routes are registered only when telephony adapter is configured
      - Compliance customer routes are registered only when storage is configured
      - Root route (/) redirects unauthenticated users to /login, redirects incomplete onboarding to /onboarding, otherwise redirects to /operator/review-queue

    Side effects: Logs warning if admin inject routes are registered, Logs error if ADMIN_INJECT_TOKEN is set in production, Logs warning if demo-chat surface is skipped due to missing transport or API key, Calls initSentry(env) at module level, Queries database for onboarding state on root route access
    Idempotent: no
    """
    ...

def defaultOauthProviders(
    env: ReturnType<typeof loadEnv>,
) -> readonly OauthProvider[]:
    """
    Constructs the default list of OAuth providers based on environment variables. Returns GoogleOauthProvider if GCP_REEVE_OAUTH_CLIENT_ID and GCP_REEVE_OAUTH_CLIENT_SECRET are set; returns IntuitOauthProvider if INTUIT_REEVE_CLIENT_ID and INTUIT_REEVE_CLIENT_SECRET are set.

    Postconditions:
      - Returns an array of OauthProvider instances
      - Array is empty if no OAuth credentials are configured
      - Array contains GoogleOauthProvider if GCP OAuth credentials are set
      - Array contains IntuitOauthProvider if Intuit OAuth credentials are set

    Side effects: none
    Idempotent: no
    """
    ...

def defaultGreetingProvider() -> VoicemailGreetingProvider:
    """
    Constructs the default VoicemailGreetingProvider that resolves tenant ID to tenant name and voice mode. Falls back to neutral greeting if tenant lookup fails.

    Postconditions:
      - Returns a DefaultGreetingProvider instance
      - Provider's resolver function queries getTenantById(tenantId)
      - Provider returns { name: tenant.name, voiceMode: tenant.voiceMode } on success
      - Provider returns { name: 'this business', voiceMode: 'voicemail' } if tenant lookup fails

    Side effects: none
    Idempotent: no
    """
    ...

def noopEmailSender() -> EmailSender:
    """
    Returns a no-op EmailSender that logs a warning instead of sending emails. Used when RESEND_REEVE_API_KEY is not configured.

    Postconditions:
      - Returns an EmailSender object with a send method
      - send method logs a warning with recipient and subject
      - send method does not send actual emails

    Side effects: none
    Idempotent: no
    """
    ...

def buildPhoneProvisioner(
    apiKey: string,
    baseUrl: string,
    signet: SignetClient,
) -> PhoneProvisioner:
    """
    Constructs a PhoneProvisioner function that provisions a phone number for a tenant via Telnyx REST API. Wraps provisionTenantNumber with a RestTelnyxProvisioningClient.

    Postconditions:
      - Returns an async function that provisions a phone number
      - Returned function accepts { tenantId, areaCode? }
      - Returned function returns { phoneNumber: string, alreadyProvisioned: boolean }

    Errors:
      - ProvisioningError (Error): If provisionTenantNumber fails (Telnyx API error, validation error)

    Side effects: none
    Idempotent: no
    """
    ...

def buildPricingBootstrapEnqueue(
    databaseUrl: string,
) -> PricingBootstrapEnqueue:
    """
    Constructs a PricingBootstrapEnqueue function that sends pricing-bootstrap jobs to pg-boss. Lazily initializes a PgBoss instance on first call, caching the promise. Clears cache on start failure to allow retry.

    Postconditions:
      - Returns an async function that enqueues pricing-bootstrap jobs
      - PgBoss instance is started on first invocation
      - PgBoss instance is cached in module-level cachedPricingBoss
      - Cache is cleared if boss.start() fails

    Errors:
      - PgBossStartError (Error): If PgBoss.start() fails (database connection error)
      - EnqueueError (Error): If makeBossEnqueue(boss)(data) fails

    Side effects: Initializes and starts PgBoss instance, Registers error handler on PgBoss instance
    Idempotent: no
    """
    ...

def noopAgentTransport() -> AgentTransport:
    """
    Returns a no-op AgentTransport that logs a warning and returns a stub response. Used when ANTHROPIC_API_KEY is not configured.

    Postconditions:
      - Returns an AgentTransport object with a run method
      - run method logs a warning
      - run method returns { toolUses: [], text: '...stub response...', stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } }

    Side effects: none
    Idempotent: no
    """
    ...

async def pingDatabase() -> Promise<boolean>:
    """
    Lightweight database liveness check for readiness probe. Executes 'SELECT 1' against the auth pool with a 1500ms timeout. Clears timeout on success to avoid unhandled rejection noise in Sentry.

    Preconditions:
      - getAuthPool() returns a valid pg.Pool instance

    Postconditions:
      - Returns true if database responds within HEALTH_DB_TIMEOUT_MS (1500ms)
      - Returns false if database query fails or times out
      - Timeout timer is cleared before function returns

    Side effects: none
    Idempotent: no
    """
    ...

async def readinessHandler(
    c: Context,
) -> Promise<Response>:
    """
    HTTP handler for /health/ready and /health endpoints. Returns 200 with status 'ok' if database is reachable, or 503 with status 'degraded' if database is unreachable or admin inject 'health.db_unreachable' is active. Public response body is identical for real vs injected failures; logs distinguish them.

    Postconditions:
      - Returns JSON response with { status, version, env, checks: { db } }
      - Returns 200 if database is reachable and no injected failure
      - Returns 503 if database is unreachable or 'health.db_unreachable' is injected
      - Logs warning if readiness probe fails (real or injected)

    Side effects: Calls isInjectedFailure('health.db_unreachable'), Calls pingDatabase() if not injected, Logs warning if probe is degraded
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['BuildAppOptions', 'buildApp', 'defaultOauthProviders', 'defaultGreetingProvider', 'noopEmailSender', 'buildPhoneProvisioner', 'Error', 'buildPricingBootstrapEnqueue', 'noopAgentTransport', 'pingDatabase', 'readinessHandler']
