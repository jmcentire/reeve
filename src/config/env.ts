import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'staging', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(8080),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),

  DATABASE_URL: z.string().url(),
  // Privileged auth-flow connection. Required in production/staging
  // (auth-pool.ts throws when unset and NODE_ENV !== 'development').
  // Unset in dev defaults to a Mac-superuser fallback (see auth-pool.ts).
  AUTH_DATABASE_URL: z.string().url().optional(),

  ANTHROPIC_API_KEY: z.string().optional(),

  // Apprentice integration (v0.5+). The apprentice service is a
  // separate process running ~/Code/apprentice that routes inference
  // between local + frontier models per skill. When base URL is set,
  // reeve's agent loop calls it instead of Anthropic directly. When
  // unset, the client surfaces a typed error and callers fall back
  // to the v0 direct-Anthropic path. Auth is HMAC via API key.
  APPRENTICE_REEVE_BASE_URL: z.string().url().optional(),
  APPRENTICE_REEVE_API_KEY: z.string().optional(),

  // Resend transactional email key. Profile convention is
  // <VENDOR>_REEVE_<ROLE>.
  RESEND_REEVE_API_KEY: z.string().optional(),
  REEVE_BASE_URL: z.string().url().default('http://localhost:8080'),
  REEVE_MAGIC_LINK_FROM: z.string().default('Reeve <hello@reeve.tools>'),

  PLIVO_AUTH_ID: z.string().optional(),
  PLIVO_AUTH_TOKEN: z.string().optional(),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  // Telnyx is the v0 primary telephony vendor (per the project decision).
  // The signing key is a PEM-encoded Ed25519 SubjectPublicKeyInfo from
  // the Messaging Profile dashboard.
  TELNYX_REEVE_API_KEY: z.string().optional(),
  TELNYX_REEVE_PUBLIC_SIGNING_KEY_PEM: z.string().optional(),

  // Set to 'true' to skip booting the pg-boss sender from the web
  // process — used by tests and local dev where no scheduler is
  // running. Production leaves this unset; the onboarder enqueues
  // pricing-bootstrap jobs that the scheduler process consumes.
  REEVE_DISABLE_PRICING_QUEUE: z
    .string()
    .optional()
    .transform((v) => v === 'true'),

  // <VENDOR>_REEVE_<ROLE> naming convention. Restricted key is optional —
  // sandbox dev uses the secret key directly; production wants restricted.
  GCP_REEVE_OAUTH_CLIENT_ID: z.string().optional(),
  GCP_REEVE_OAUTH_CLIENT_SECRET: z.string().optional(),

  STRIPE_REEVE_SECRET_KEY: z.string().optional(),
  STRIPE_REEVE_RESTRICTED_KEY: z.string().optional(),
  STRIPE_REEVE_PUBLISHABLE_KEY: z.string().optional(),
  STRIPE_REEVE_WEBHOOK_SECRET: z.string().optional(),

  // PLATFORM subscription billing (Stripe Billing). This is
  // the ONE platform Stripe account that bills tenants for the Reeve SaaS
  // subscription — distinct from the per-tenant Connect Express keys above
  // (which are signet-scoped, merchant-of-record rails). The platform
  // billing secret key is the same STRIPE_REEVE_SECRET_KEY (one account);
  // these add the plan/price + webhook-signing config the billing slice needs.
  //
  // The default price id the self-serve subscription is created on. Config-
  // driven so changing the plan never touches code. Unset (dev/test) -> the
  // adapter/onboarding refuses to create a live subscription and the billing
  // step stays in its safe stub.
  STRIPE_PLATFORM_PRICE_ID: z.string().optional(),
  // Trial length in days for new self-serve subscriptions. 0 = no trial
  // (charge at subscription creation). Default 14.
  STRIPE_PLATFORM_TRIAL_DAYS: z.coerce.number().int().nonnegative().default(14),
  // The signing secret for the PLATFORM billing webhook endpoint (whsec_*).
  // Distinct from STRIPE_REEVE_WEBHOOK_SECRET (Connect events) so the two
  // surfaces rotate independently. Verified by the adapter's
  // constructEvent before any billing_state transition. Unset -> the direct
  // webhook route fail-closes (no event is ever applied without a verified
  // signature).
  STRIPE_PLATFORM_WEBHOOK_SECRET: z.string().optional(),

  INTUIT_REEVE_CLIENT_ID: z.string().optional(),
  INTUIT_REEVE_CLIENT_SECRET: z.string().optional(),
  // Which QBO API host the importer hits. 'sandbox' is the safe
  // default — production wiring must opt in explicitly. The importer
  // (src/adapters/imports/qbo.ts) accepts a per-instance override;
  // ops/scripts and operator-triggered imports should pass this env
  // value through.
  QBO_ENV: z.enum(['sandbox', 'production']).default('sandbox'),

  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET: z.string().optional(),
  R2_ENDPOINT: z.string().url().optional(),

  SIGNET_STUB_ENCRYPTION_KEY: z.string().min(16),

  // Sentry. Optional — absent DSN means observability falls back to
  // structured logs only. Production deploys should set this. The
  // SENTRY_REEVE_TOKEN and SENTRY_REEVE_API_KEY values in ~/.profile
  // are auth tokens for source-map uploads via the Sentry CLI; they
  // are NOT the DSN and the runtime SDK does not consume them.
  SENTRY_REEVE_DSN: z.string().url().optional(),

  // BetterStack uptime monitoring. The runtime does not call into
  // BetterStack — BetterStack pings /health/ready externally. The
  // key is captured here so ops scripts (programmatic monitor
  // creation, status-page wiring) can use it.
  BETTERSTACK_REEVE_API_KEY: z.string().optional(),

  // Alarm-runner dead-man's-switch heartbeat (Better Stack heartbeat
  // pattern: https://uptime.betterstack.com/api/v1/heartbeat/<token>;
  // the monitor pages when pings STOP arriving). The alarm runner GETs
  // this URL after every fully-successful evaluation cycle, so a dead
  // pg-boss scheduler or alarm runner surfaces at the external monitor
  // instead of silently not evaluating. Required in staging/production
  // (configureAlarmHeartbeatFromEnv throws at boot when unset);
  // optional in dev/test (heartbeat disabled).
  ALARM_HEARTBEAT_URL: z.string().url().optional(),

  // Cloudflare account + API token. Used by ops scripts that
  // provision R2 buckets, manage zones, etc. Not consumed by the
  // application runtime.
  CF_REEVE_ACCOUNT_ID: z.string().optional(),
  CF_REEVE_API_TOKEN: z.string().optional(),
  CF_R2_ACCOUNT_ID: z.string().optional(),
  CF_R2_AWS_S3_API: z.string().url().optional(),

  // Neon control-plane API key. Used by ops scripts to manage the
  // Neon project (branches, restore points, etc.). The runtime
  // connects to Postgres via DATABASE_URL only.
  NEON_API_KEY: z.string().optional(),

  // Bearer token that gates the /admin/inject/* test-harness routes.
  // Absent = the routes don't register at all (preferred for dev and
  // prod-once-launch-rehearsal-is-done). Present = pre-launch alert
  // verification can run against staging by passing the token.
  ADMIN_INJECT_TOKEN: z.string().min(16).optional(),

  // Platform-admin (super-admin console) allowlist. Comma-separated
  // email addresses, matched case-insensitively (trimmed + lowercased)
  // against the AUTHENTICATED operator's email. Only operators on this
  // list reach /admin. FAIL-CLOSED: an unset or empty value denies ALL
  // /admin access — the console is never open by default. The
  // platform_admin LifecycleActor passed to the provisioning service is
  // derived from the authenticated session, NEVER from this list or any
  // client input; the list is purely the gate, not the identity source.
  REEVE_PLATFORM_ADMIN_EMAILS: z.string().optional(),

  // Tenant id that beta-interest form submissions are ingested into
  // as synthesized inbound emails. When set, the marketing-form
  // POST creates a customer + inbound email in this tenant's queue
  // so the founder reviews leads through reeve's normal flow
  // (eat-the-dog-food). Unset (dev/staging) → leads still land in
  // the beta_interest table but no synthesized inbound is created.
  REEVE_BETA_INTEREST_TENANT_ID: z.string().uuid().optional(),

  // Demo-chat tenant id. The public POST /demo-chat endpoint runs
  // the receptionist against this tenant; visitors' messages land
  // here as synthesized inbound. Should have HIPAA + TCPA active so
  // the gates demonstrate their behavior to visitors who probe
  // them. When unset, the demo-chat surface is disabled.
  REEVE_DEMO_CHAT_TENANT_ID: z.string().uuid().optional(),

  // Daily cost ceiling for the demo-chat surface, in dollars. The
  // endpoint sums today's cost ledger before each LLM call; if the
  // sum would exceed the ceiling, the surface returns a "demo
  // unavailable" + email-capture response instead. Defaults to
  // $20/day — enough for a launch demo, defends against inference-
  // cost DDoS.
  REEVE_DEMO_CHAT_DAILY_CEILING_USD: z.coerce.number().positive().default(20),

  // Route the receptionist through apprentice's /v1/run (#97) instead
  // of the Claude tool-use loop. When 'true', the receptionist
  // decomposes into two apprentice skill calls
  // (route_inbound_message + per-tool drafting) per
  // docs/apprentice-tool-routing.md. When unset or any other value,
  // the legacy Claude path runs. Opt-in only; production tenants
  // stay on the Claude path until apprentice's per-skill confidence
  // is observed to match or exceed it.
  REEVE_RECEPTIONIST_VIA_APPRENTICE: z.enum(['true', 'false']).optional(),

  // Stack-component HTTP integrations. Each is optional — the client
  // gracefully no-ops when unset, logging once at boot. Set in Fly
  // secrets when the upstream service is deployed; the integration
  // lights up automatically.
  //
  // BATON: adapter-control endpoint that exposes GET /taint. That endpoint
  // drains Baton's in-memory taint buffer, so Reeve records every response in
  // Postgres before its alarm reads the local sliding window. Required in
  // staging/production by check-prod-env and alarm runtime configuration.
  BATON_REEVE_CONTROL_URL: z.string().url().optional(),
  BATON_REEVE_CONTROL_API_KEY: z.string().optional(),
  //
  // VIGIL: anomaly forensic + dismiss API. Operator dashboard fetches
  //   /v1/anomalies?tenant_id=... to surface drift. See ~/Code/vigil.
  VIGIL_HTTP_URL: z.string().url().optional(),
  // CHRONICLER: event collection + story assembly. Reeve POSTs
  //   correlated events to /v1/events for cross-component story
  //   assembly. See ~/Code/chronicler.
  CHRONICLER_HTTP_URL: z.string().url().optional(),
  CHRONICLER_API_KEY: z.string().optional(),
  // TESSERA: tamper-evident audit hash chain. Every Reeve event
  //   gets shipped to Tessera as an independent integrity channel.
  //   See ~/Code/tessera.
  TESSERA_HTTP_URL: z.string().url().optional(),
  TESSERA_API_KEY: z.string().optional(),
  // SCRAM: emergency kill-switch coordinator. Reeve registers its
  //   kill conditions and queries readonly state. See ~/Code/scram.
  SCRAM_HTTP_URL: z.string().url().optional(),
  SCRAM_API_KEY: z.string().optional(),
  // Boot-only emergency override per scram ADR-001. When set to '1'
  // at process start, Reeve refuses all writes and serves 503 on
  // mutating routes. Cached at module import — runtime changes are
  // ignored. Use to recover from a bad release without redeploying.
  SCRAM_FORCE_READONLY: z.enum(['1', '0']).optional(),

  // TESSERA: Ed25519 signing key for offline-verifiable attestation
  //   of Reeve's event-chain root. PEM-encoded private key. The
  //   tessera-exporter cron writes signed receipts to R2; consumers
  //   verify with the matching public key (TESSERA_SIGNING_KEY_PUBLIC).
  //   When unset, the exporter is a no-op (graceful fallback).
  TESSERA_SIGNING_KEY_PRIVATE_PEM: z.string().optional(),
  TESSERA_SIGNING_KEY_PUBLIC_PEM: z.string().optional(),
  TESSERA_SIGNING_KEY_ID: z.string().optional(),
  // R2 bucket for tessera receipts. Receipts written under
  // tessera/receipts/<tenant_id_or_cluster>/<batch_id>.json.
  // Reuses the existing R2 credentials (CLOUDFLARE_R2_*).
  TESSERA_R2_BUCKET: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;

let cached: Env | undefined;

export function loadEnv(): Env {
  if (cached) return cached;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  cached = parsed.data;
  return cached;
}
