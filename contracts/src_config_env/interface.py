# === Environment Configuration Loader (src_config_env) v1 ===
#  Dependencies: zod
# Validates and loads environment variables using Zod schema validation. Provides a cached, type-safe configuration object for the Reeve application with support for multiple environments (development, staging, production, test). Includes configuration for database connections, third-party API keys (Anthropic, Stripe, Twilio, Telnyx, etc.), observability (Sentry, BetterStack), and operational parameters.

# Module invariants:
#   - cached variable holds at most one Env instance across the module's lifetime
#   - envSchema is immutable and defines the complete validation contract
#   - DATABASE_URL is always required and must be a valid URL
#   - SIGNET_STUB_ENCRYPTION_KEY is always required and must be at least 16 characters
#   - Default values: NODE_ENV='development', PORT=8080, LOG_LEVEL='info', REEVE_BASE_URL='http://localhost:8080', REEVE_MAGIC_LINK_FROM='Reeve <hello@reeve.tools>', QBO_ENV='sandbox', REEVE_DEMO_CHAT_DAILY_CEILING_USD=20
#   - REEVE_DISABLE_PRICING_QUEUE transforms string 'true' to boolean true, all other values to false
#   - Once cached, loadEnv() always returns the same object reference
#   - All URL fields (when present) are validated as proper URLs by Zod
#   - All UUID fields (when present) are validated as proper UUIDs by Zod
#   - All enum fields only accept their specified values

class Env:
    """Type-safe environment configuration object inferred from envSchema. Contains all validated environment variables with proper types and defaults applied."""
    NODE_ENV: string                         # required, custom(enum(['development', 'staging', 'production', 'test'])), Application environment mode
    PORT: number                             # required, custom(int().positive()), Server port number
    LOG_LEVEL: string                        # required, custom(enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal'])), Logging verbosity level
    DATABASE_URL: string                     # required, custom(url()), Primary database connection URL
    AUTH_DATABASE_URL: string | undefined = None # optional, custom(url()), Privileged auth-flow database connection. Required in production/staging
    ANTHROPIC_API_KEY: string | undefined = None # optional, Anthropic API key for Claude LLM access
    RESEND_REEVE_API_KEY: string | undefined = None # optional, Resend transactional email API key
    REEVE_BASE_URL: string                   # required, custom(url()), Base URL for Reeve application
    REEVE_MAGIC_LINK_FROM: string            # required, From address for magic link emails
    PLIVO_AUTH_ID: string | undefined = None # optional, Plivo telephony auth ID
    PLIVO_AUTH_TOKEN: string | undefined = None # optional, Plivo telephony auth token
    TWILIO_ACCOUNT_SID: string | undefined = None # optional, Twilio account SID
    TWILIO_AUTH_TOKEN: string | undefined = None # optional, Twilio auth token
    TELNYX_REEVE_API_KEY: string | undefined = None # optional, Telnyx API key (v0 primary telephony vendor)
    TELNYX_REEVE_PUBLIC_SIGNING_KEY_PEM: string | undefined = None # optional, Telnyx PEM-encoded Ed25519 signing key
    REEVE_DISABLE_PRICING_QUEUE: boolean = None # optional, When true, skips booting pg-boss sender (used in tests and local dev)
    GCP_REEVE_OAUTH_CLIENT_ID: string | undefined = None # optional, Google Cloud OAuth client ID
    GCP_REEVE_OAUTH_CLIENT_SECRET: string | undefined = None # optional, Google Cloud OAuth client secret
    STRIPE_REEVE_SECRET_KEY: string | undefined = None # optional, Stripe secret key
    STRIPE_REEVE_RESTRICTED_KEY: string | undefined = None # optional, Stripe restricted key (production preference)
    STRIPE_REEVE_PUBLISHABLE_KEY: string | undefined = None # optional, Stripe publishable key
    STRIPE_REEVE_WEBHOOK_SECRET: string | undefined = None # optional, Stripe webhook secret
    INTUIT_REEVE_CLIENT_ID: string | undefined = None # optional, Intuit QuickBooks OAuth client ID
    INTUIT_REEVE_CLIENT_SECRET: string | undefined = None # optional, Intuit QuickBooks OAuth client secret
    QBO_ENV: string                          # required, custom(enum(['sandbox', 'production'])), QuickBooks Online API environment (sandbox is safe default)
    R2_ACCESS_KEY_ID: string | undefined = None # optional, Cloudflare R2 access key ID
    R2_SECRET_ACCESS_KEY: string | undefined = None # optional, Cloudflare R2 secret access key
    R2_BUCKET: string | undefined = None     # optional, Cloudflare R2 bucket name
    R2_ENDPOINT: string | undefined = None   # optional, custom(url()), Cloudflare R2 endpoint URL
    SIGNET_STUB_ENCRYPTION_KEY: string       # required, length(min(16)), Encryption key for signet stub (minimum 16 characters)
    SENTRY_REEVE_DSN: string | undefined = None # optional, custom(url()), Sentry DSN for error tracking (optional, falls back to structured logs)
    BETTERSTACK_REEVE_API_KEY: string | undefined = None # optional, BetterStack uptime monitoring API key (for ops scripts)
    CF_REEVE_ACCOUNT_ID: string | undefined = None # optional, Cloudflare account ID (for ops scripts)
    CF_REEVE_API_TOKEN: string | undefined = None # optional, Cloudflare API token (for ops scripts)
    CF_R2_ACCOUNT_ID: string | undefined = None # optional, Cloudflare R2 account ID
    CF_R2_AWS_S3_API: string | undefined = None # optional, custom(url()), Cloudflare R2 AWS S3 API URL
    NEON_API_KEY: string | undefined = None  # optional, Neon control-plane API key (for ops scripts)
    ADMIN_INJECT_TOKEN: string | undefined = None # optional, length(min(16)), Bearer token for /admin/inject/* test-harness routes (minimum 16 characters)
    REEVE_BETA_INTEREST_TENANT_ID: string | undefined = None # optional, custom(uuid()), Tenant ID for beta-interest form submission ingestion
    REEVE_DEMO_CHAT_TENANT_ID: string | undefined = None # optional, custom(uuid()), Tenant ID for public demo-chat endpoint
    REEVE_DEMO_CHAT_DAILY_CEILING_USD: number # required, custom(positive()), Daily cost ceiling for demo-chat in USD (prevents inference-cost DDoS)

def loadEnv() -> Env:
    """
    Parses and validates environment variables from process.env against the envSchema. Returns a cached Env object on subsequent calls. Throws an Error if validation fails.

    Preconditions:
      - process.env must be available
      - DATABASE_URL must be a valid URL string
      - SIGNET_STUB_ENCRYPTION_KEY must be at least 16 characters

    Postconditions:
      - Returns a validated Env object conforming to envSchema
      - Result is cached in module-level 'cached' variable
      - Subsequent calls return the same cached object without re-parsing
      - All required fields are present in the returned object
      - All optional fields with defaults have their default values if unset
      - All coerced values (PORT, REEVE_DEMO_CHAT_DAILY_CEILING_USD) are properly typed
      - REEVE_DISABLE_PRICING_QUEUE is transformed to boolean (true if 'true', false otherwise)

    Errors:
      - ValidationError (Error): envSchema.safeParse(process.env) returns success: false
          message: Invalid environment configuration:\n<formatted validation issues>
      - MissingRequiredField (Error): DATABASE_URL is missing or invalid
          path: DATABASE_URL
      - MissingRequiredField (Error): SIGNET_STUB_ENCRYPTION_KEY is missing or shorter than 16 characters
          path: SIGNET_STUB_ENCRYPTION_KEY
      - InvalidEnumValue (Error): NODE_ENV is not one of ['development', 'staging', 'production', 'test']
          path: NODE_ENV
      - InvalidUrlFormat (Error): Any URL field (DATABASE_URL, AUTH_DATABASE_URL, REEVE_BASE_URL, etc.) is malformed
          path: <field_name>
      - InvalidUuidFormat (Error): REEVE_BETA_INTEREST_TENANT_ID or REEVE_DEMO_CHAT_TENANT_ID is not a valid UUID
          path: <field_name>

    Side effects: Reads from process.env, Caches parsed result in module-level variable 'cached'
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['Env', 'loadEnv', 'Error']
