import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { registerBatonEventContract } from '@stack/covenant/contracts/reeve-baton-event.contract';
import { type Context, Hono } from 'hono';
import PgBoss from 'pg-boss';
import type { EmailSender } from '../adapters/email/interface.js';
import { ResendEmailSender } from '../adapters/email/resend.js';
import { HousecallProAdapter } from '../adapters/fsm/housecallpro.js';
import { AnthropicTransport } from '../adapters/llm/anthropic.js';
import { GoogleOauthProvider } from '../adapters/oauth/google.js';
import type { OauthProvider } from '../adapters/oauth/interface.js';
import { IntuitOauthProvider } from '../adapters/oauth/intuit.js';
import type { PaymentsConnect } from '../adapters/payments/interface.js';
import type { PlatformBilling } from '../adapters/payments/stripe-billing-interface.js';
import { StripeBillingAdapter } from '../adapters/payments/stripe-billing.js';
import { StripeConnectAdapter } from '../adapters/payments/stripe-connect.js';
import type { Telephony } from '../adapters/telephony/interface.js';
import { TelnyxAdapter } from '../adapters/telephony/telnyx.js';
import type { AgentTransport } from '../agents/runtime.js';
import {
  configureAlarmHeartbeatFromEnv,
  configureAlarmPagerFromEnv,
  configureAlarmTaintClientFromEnv,
  registerDefaultAlarms,
} from '../alarms/index.js';
import { registerDefaultCanaryThresholds } from '../canary/index.js';
import { loadEnv } from '../config/env.js';
import { getReeveVersion } from '../config/version.js';
import { DefaultGreetingProvider, type VoicemailGreetingProvider } from '../jobs/inbound-voice.js';
import { makeBossEnqueue } from '../jobs/pricing-bootstrap-from-onboarding.js';
import { RestTelnyxProvisioningClient, provisionTenantNumber } from '../jobs/provision-tenant.js';
import { createNotificationPublisher } from '../notifications/publisher.js';
import { logger } from '../observability/logger.js';
import {
  isScramForceReadonly,
  registerReeveKillConditions,
} from '../observability/scram/client.js';
import { captureException, initSentry } from '../observability/sentry.js';
import { runContinuousSmoke } from '../observability/smoke-watch.js';
import { installStackAdapters } from '../observability/stack-adapters.js';
import {
  recordComponentHealth,
  runAggregatorOnce,
  runStackHealthProbe,
} from '../observability/stack-health/index.js';
import { getAuthPool } from '../persistence/auth-pool.js';
import { getOnboardingState } from '../persistence/tenant-onboarding.js';
import { getTenantById } from '../persistence/tenants.js';
import type { SignetClient } from '../signet/interface.js';
import { getSignet } from '../signet/stub.js';
import { R2Storage } from '../storage/r2.js';
import type { ObjectStorage } from '../storage/r2.js';
import { aboutRoutes } from './about.js';
import { adminConsoleRoutes } from './admin/console.js';
import { adminInjectRoutes, isInjectedFailure } from './admin/inject.js';
import { attestationRoutes } from './attestations.js';
import { acceptInviteRoutes } from './auth/accept-invite.js';
import { type AuthFlows, createAuthFlows } from './auth/flows.js';
import { sessionMiddleware } from './auth/middleware.js';
import { oauthRoutes } from './auth/oauth-routes.js';
import { authRoutes } from './auth/routes.js';
import { stripeRoutes } from './auth/stripe-routes.js';
import { factoryConversationRoutes } from './factory/conversation.js';
import { factoryDemoRoutes } from './factory/demo.js';
import { factoryIntakeRoutes } from './factory/intake.js';
import { factoryReviewRoutes } from './factory/review.js';
import { betaInterestRoutes } from './marketing/beta-interest.js';
import { demoChatRoutes } from './marketing/demo-chat.js';
import { requestLogMiddleware } from './middleware/request-log.js';
import { scramReadonlyMiddleware } from './middleware/scram-readonly.js';
import { onboardingRoutes } from './onboarding/routes.js';
import { analystRoutes } from './operator/analyst.js';
import { auditChainRoutes } from './operator/audit-chain.js';
import { operatorChatRoutes } from './operator/chat.js';
import { customerRoutes } from './operator/customers.js';
import { operatorDashboardRoutes } from './operator/dashboard.js';
import { integrationsRoutes } from './operator/integrations.js';
import { notificationsRoutes } from './operator/notifications.js';
import { operatorPublicProfileRoutes } from './operator/public-profile.js';
import { reviewQueueRoutes } from './operator/review-queue.js';
import { rolesRoutes } from './operator/roles.js';
import { settingsRoutes } from './operator/settings.js';
import { teamRoutes } from './operator/team.js';
import { ticketsRoutes } from './operator/tickets.js';
import { witnessInboxRoutes } from './operator/witness-inbox.js';
import { publicBookingRoutes } from './public/booking.js';
import { publicProfileRoutes } from './public/profile.js';
import { saasOnboardingRoutes } from './saas/onboarding.js';
import { saasSignupRoutes } from './saas/signup.js';
import { smokeRoutes } from './smoke/routes.js';
import { housecallProWebhookRoutes } from './webhooks/housecallpro.js';
import { stripeBillingWebhookRoutes } from './webhooks/stripe-billing.js';
import { telnyxWebhookRoutes } from './webhooks/telnyx.js';

const env = loadEnv();

// Sentry has to initialize before the first error can be captured.
// initSentry is idempotent and a no-op when SENTRY_REEVE_DSN is unset, so
// dev/test environments stay quiet.
initSentry(env);

export interface BuildAppOptions {
  readonly emailSender?: EmailSender;
  readonly baseUrl?: string;
  readonly secureCookies?: boolean;
  readonly authFlows?: AuthFlows;
  readonly paymentsConnect?: PaymentsConnect;
  readonly platformBilling?: PlatformBilling;
  readonly signet?: SignetClient;
  readonly oauthProviders?: readonly OauthProvider[];
  readonly agentTransport?: AgentTransport;
  readonly telephony?: Telephony;
  readonly greetingProvider?: VoicemailGreetingProvider;
  readonly storage?: ObjectStorage;
  // Override the production pricing-bootstrap enqueue (tests pass a
  // stub or undefined; production wires the pg-boss-backed sender).
  readonly pricingBootstrapEnqueue?:
    | import('../jobs/pricing-bootstrap-from-onboarding.js').PricingBootstrapEnqueue
    | undefined;
  // Override for the founder-tenant id that beta-interest submissions
  // ingest into as inbound emails. Tests pass this directly instead
  // of relying on the cached env var.
  readonly betaInterestTenantId?: string;
  // Override for the demo-chat tenant id and transport. Tests pass
  // a ScriptedTransport that returns deterministic supervisor +
  // receptionist replies.
  readonly demoChatTenantId?: string;
  readonly demoChatTransport?: AgentTransport;
}

const SESSION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

export function buildApp(options: BuildAppOptions = {}): Hono {
  const app = new Hono();

  // Unhandled errors get captured to Sentry (no-op when DSN is unset)
  // and surface as 500 to the caller. Hono's default behavior is to
  // bubble; we want both: log + Sentry + a clean 500 body.
  app.onError((err, c) => {
    const path = c.req.path;
    logger.error(
      { err: err instanceof Error ? err.message : String(err), path },
      'unhandled error in request handler',
    );
    captureException(err, { path, method: c.req.method });
    return c.json({ error: 'internal server error' }, 500);
  });

  const baseUrl = options.baseUrl ?? env.REEVE_BASE_URL;
  const secureCookies = options.secureCookies ?? env.NODE_ENV !== 'development';

  const emailSender =
    options.emailSender ??
    (env.RESEND_REEVE_API_KEY
      ? new ResendEmailSender({
          apiKey: env.RESEND_REEVE_API_KEY,
          defaultFrom: env.REEVE_MAGIC_LINK_FROM,
        })
      : noopEmailSender());

  const flows =
    options.authFlows ??
    createAuthFlows({
      emailSender,
      baseUrl,
      magicLinkSenderAddress: env.REEVE_MAGIC_LINK_FROM,
    });

  // Request-log middleware runs first so every request — including
  // 404s and unauthenticated calls — gets a structured log line.
  // sessionMiddleware comes after so the request log can pick up
  // tenant context from auth when present.
  app.use('*', requestLogMiddleware);
  // scram-readonly runs before session so the 503 fires fast — no
  // point looking up the operator if we're going to refuse the write.
  app.use('*', scramReadonlyMiddleware);
  app.use('*', sessionMiddleware);

  // Same-origin static assets (Zen-Garden foundation, plan 05 Phase 0). Serves
  // the built /assets/design.css (and any future built asset) from the public
  // dir alongside the Tailwind CDN during the migration. `root` is cwd-relative
  // and serveStatic rejects absolute paths, so pick it from where THIS module
  // runs: dist/ in a compiled deploy (staging/prod), src/ under tsx (dev/test).
  const assetRoot = import.meta.url.includes('/dist/') ? './dist/web/public' : './src/web/public';
  app.use('/assets/*', serveStatic({ root: assetRoot }));

  // Liveness: process is up. Always 200 unless the runtime is broken
  // enough that the request loop itself can't respond. Fly's liveness
  // probe targets this — restarting on a 200 here would be wrong.
  app.get('/health/live', (c) =>
    c.json({
      status: 'ok',
      version: getReeveVersion(),
      env: env.NODE_ENV,
    }),
  );

  // Readiness: process is up AND its critical dependencies (Postgres)
  // are reachable. Fly's readiness probe and BetterStack's external
  // monitor target this. 503 routes traffic away from this instance
  // while the runtime stays alive — the right behavior when the DB
  // blips. The DB check uses the auth pool (no tenant context) and a
  // hard timeout so a slow Postgres can't hang the probe.
  //
  // The admin inject harness can flip 'health.db_unreachable' to
  // simulate a DB outage without touching the real database — used
  // pre-launch to verify pager wiring. The injected/real distinction
  // appears in the LOG line only; the public 503 body is identical
  // either way so an external scanner can't fingerprint a rehearsal.
  app.get('/health/ready', readinessHandler);
  app.on('HEAD', '/health/ready', readinessHandler);

  // Backwards-compatible alias for /health/ready. KEEP IN SYNC — the
  // alias is the same handler, not a copy.
  app.get('/health', readinessHandler);
  app.on('HEAD', '/health', readinessHandler);

  // Admin inject routes — only registered when ADMIN_INJECT_TOKEN is
  // set AND NODE_ENV !== 'production'. Rehearsal happens against
  // staging; production can never have the harness exposed even if a
  // token were set by mistake. The env validator also fails on this
  // condition so the deploy never reaches a running machine.
  if (env.ADMIN_INJECT_TOKEN && env.NODE_ENV !== 'production') {
    app.route('/', adminInjectRoutes({ token: env.ADMIN_INJECT_TOKEN }));
    logger.warn(
      { env: env.NODE_ENV },
      'admin inject routes registered — ADMIN_INJECT_TOKEN is set; unset after rehearsal',
    );
  } else if (env.ADMIN_INJECT_TOKEN && env.NODE_ENV === 'production') {
    logger.error(
      'admin inject routes REFUSED to register in production despite ADMIN_INJECT_TOKEN being set; unset the secret immediately',
    );
  }

  app.route(
    '/',
    authRoutes({
      flows,
      secureCookies,
      sessionMaxAgeMs: SESSION_MAX_AGE_MS,
    }),
  );

  // Self-serve SaaS surface. PUBLIC signup (GET/POST /saas/signup) mints a
  // PENDING tenant via the provisioning service with a self_serve
  // LifecycleActor, creates the owner operator, and establishes the owner
  // session — then redirects into the AUTHENTICATED owner onboarding step
  // flow (/saas/onboarding), which configures the commitment envelope and
  // drives provisioning_state. ACTIVATION STAYS GATED: a self_serve actor
  // cannot self-activate (the provisioning service refuses it); a platform
  // admin activates from the super-admin console above.
  app.route(
    '/',
    saasSignupRoutes({
      secureCookies,
      sessionMaxAgeMs: SESSION_MAX_AGE_MS,
    }),
  );
  app.route('/', saasOnboardingRoutes());

  const signet = options.signet ?? getSignet();
  const paymentsConnect =
    options.paymentsConnect ??
    (env.STRIPE_REEVE_SECRET_KEY
      ? new StripeConnectAdapter({ secretKey: env.STRIPE_REEVE_SECRET_KEY })
      : undefined);
  if (paymentsConnect) {
    app.route('/', stripeRoutes({ paymentsConnect, signet, baseUrl }));
  }

  const platformBilling =
    options.platformBilling ??
    (env.STRIPE_REEVE_SECRET_KEY
      ? new StripeBillingAdapter({
          secretKey: env.STRIPE_REEVE_SECRET_KEY,
          webhookSecret: env.STRIPE_PLATFORM_WEBHOOK_SECRET ?? null,
        })
      : undefined);
  app.route('/', stripeBillingWebhookRoutes({ billing: platformBilling }));

  const oauthProviders = options.oauthProviders ?? defaultOauthProviders(env);
  for (const provider of oauthProviders) {
    const extraCallbackParams = provider.vendor === 'intuit' ? (['realmId'] as const) : undefined;
    app.route(
      '/',
      oauthRoutes({
        provider,
        signet,
        baseUrl,
        ...(extraCallbackParams ? { extraCallbackParams } : {}),
      }),
    );
  }

  // Super-admin (platform-admin) console — the SaaS platform surface.
  // Every /admin console route is behind the FAIL-CLOSED platform-admin
  // gate (requirePlatformAdmin checks the authenticated operator's email
  // against REEVE_PLATFORM_ADMIN_EMAILS). Unset allowlist → all /admin
  // denied. Distinct from the Bearer-gated /admin/inject/* harness above;
  // the path namespaces do not collide (/admin and /admin/tenants/* here,
  // /admin/inject/* there). scramReadonlyMiddleware (mounted on '*' above)
  // already guards the console's POST mutations during a kill-switch.
  app.route('/', adminConsoleRoutes());

  app.route('/', reviewQueueRoutes());
  app.route('/', rolesRoutes());
  app.route('/', operatorDashboardRoutes());
  app.route('/', ticketsRoutes());
  app.route('/', auditChainRoutes());
  app.route('/', notificationsRoutes());
  app.route('/', settingsRoutes());
  app.route('/', operatorPublicProfileRoutes({ baseUrl }));
  app.route('/', publicProfileRoutes({ baseUrl }));
  // Slice 8: Baton-polled smoke endpoints. Mounted under /smoke/*.
  app.route('/smoke', smokeRoutes());
  // /v1/about + /about — version-drift surface for stack-smoke's
  // make stack-versions. Same shape as baton's /v1/about.
  app.route('/', aboutRoutes());
  // /v1/attestations/latest — public read of the most recent Tessera
  // receipt. Verifiers confirm the chain advanced via the Ed25519
  // signature without standing DB access.
  app.route('/', attestationRoutes());
  // FSM operator integrations (Housecall Pro Connect flow + status).
  app.route('/', integrationsRoutes({ signet }));
  // FSM webhook (per-tenant URL: /webhooks/housecallpro/:tenant_id). The
  // concrete HCP adapter is constructed HERE (the composition root is the
  // only web file allowed to import an adapter VALUE — GAP-F-010) and
  // injected as the interface-typed webhook parser.
  app.route('/', housecallProWebhookRoutes({ signet, webhookParser: new HousecallProAdapter() }));
  // Public booking surface — wires the same EmailSender into a
  // NotificationPublisher so the operator gets the action_needs_review
  // notification per slice #3.
  const bookingNotificationPublisher = createNotificationPublisher({
    emailSender,
    senderAddress: env.REEVE_MAGIC_LINK_FROM,
  });
  app.route('/', publicBookingRoutes({ baseUrl, notifications: bookingNotificationPublisher }));
  app.route('/', teamRoutes({ emailSender, baseUrl }));
  app.route('/', acceptInviteRoutes({ secureCookies, sessionMaxAgeMs: SESSION_MAX_AGE_MS }));
  // Witness inbox — canonical cross-stack human-decision queue.
  app.route('/', witnessInboxRoutes());

  // Software-factory intake wizard (plan 06, Phase 1). Owner-only operator
  // surface (no-JS PRG). Mounted after the operator routes per the plan's
  // Codex-coordination note.
  app.route('/', factoryIntakeRoutes());

  // Factory demo-link redemption (plan 06, Phase 3). PUBLIC route gated by
  // the signed expiring bearer token provisionDemo mints — the token IS the
  // credential, re-verified on every request; no operator session is created
  // or required. All failure modes render one uniform error page.
  app.route('/', factoryDemoRoutes());

  // Factory review + gated-merge surface (plan 06, Phase 4). Owner-only AND
  // submitter-only (uniform 403 otherwise). The SUBMITTER approves; the merge
  // gate (src/factory/merge-gate.ts decideMerge) runs at promotion, fail-closed.
  app.route('/', factoryReviewRoutes());

  // Marketing beta-interest form endpoint. Always-on (lead capture
  // is essential), with optional ingestion into the founder's
  // tenant when REEVE_BETA_INTEREST_TENANT_ID is configured (or
  // betaInterestTenantId is passed via options for tests).
  const betaTenantId = options.betaInterestTenantId ?? env.REEVE_BETA_INTEREST_TENANT_ID;
  app.route('/', betaInterestRoutes(betaTenantId ? { betaTenantId } : {}));

  // Marketing demo-chat surface. Public POST /demo-chat. Disabled
  // when no demo tenant is configured.
  const demoTenantId = options.demoChatTenantId ?? env.REEVE_DEMO_CHAT_TENANT_ID;
  const demoTransport =
    options.demoChatTransport ??
    (env.ANTHROPIC_API_KEY ? new AnthropicTransport({ apiKey: env.ANTHROPIC_API_KEY }) : undefined);
  app.route(
    '/',
    demoChatRoutes({
      demoTenantId,
      dailyCeilingUsd: env.REEVE_DEMO_CHAT_DAILY_CEILING_USD,
      ...(demoTransport ? { transport: demoTransport } : {}),
    }),
  );
  if (demoTenantId && !demoTransport) {
    logger.warn('demo-chat surface needs options.demoChatTransport or ANTHROPIC_API_KEY');
  }

  // Object storage. Activated when all four R2_* env vars are set; the
  // compliance gateway and the voice webhook share it.
  let storage: ObjectStorage | undefined = options.storage;
  if (
    !storage &&
    env.R2_ACCESS_KEY_ID &&
    env.R2_SECRET_ACCESS_KEY &&
    env.R2_BUCKET &&
    env.R2_ENDPOINT
  ) {
    storage = new R2Storage({
      accountId: '',
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      bucket: env.R2_BUCKET,
      endpoint: env.R2_ENDPOINT,
    });
  }

  // Customers surface. Mounted UNCONDITIONALLY so the roster + a customer
  // profile are always reachable (viewing needs no object storage). Only the
  // export/delete flows enumerate R2, so they degrade gracefully (a clear
  // "not configured" response, never a 404) when storage is absent.
  app.route('/', customerRoutes(storage ? { storage } : {}));

  // Webhooks. Wired only when a telephony adapter is configured —
  // the route would otherwise reject every signature.
  const telephony =
    options.telephony ??
    (env.TELNYX_REEVE_API_KEY
      ? new TelnyxAdapter({
          apiKey: env.TELNYX_REEVE_API_KEY,
          publicSigningKeyPem: env.TELNYX_REEVE_PUBLIC_SIGNING_KEY_PEM ?? null,
          signet,
        })
      : undefined);
  if (telephony) {
    // Voice path reuses the shared storage handle from the compliance
    // gateway block above; greeting provider resolves tenant→voice_mode.
    const greetingProvider = options.greetingProvider ?? defaultGreetingProvider();
    app.route(
      '/',
      telnyxWebhookRoutes({
        adapter: telephony,
        ...(storage ? { storage } : {}),
        greetingProvider,
      }),
    );
  }

  const agentTransport =
    options.agentTransport ??
    (env.ANTHROPIC_API_KEY
      ? new AnthropicTransport({ apiKey: env.ANTHROPIC_API_KEY })
      : noopAgentTransport());
  // Production phone provisioner: wraps provisionTenantNumber +
  // RestTelnyxProvisioningClient. Only constructed when TELNYX_REEVE_API_KEY
  // is set; otherwise step 5 falls back to concierge mode (records the
  // operator's preference for the founder to run the CLI).
  const phoneProvisioner = env.TELNYX_REEVE_API_KEY
    ? buildPhoneProvisioner(env.TELNYX_REEVE_API_KEY, baseUrl, signet)
    : undefined;

  // Production pricing-bootstrap enqueue: sends a pg-boss job that the
  // scheduler process picks up. Auto-disabled in non-production envs
  // and when REEVE_DISABLE_PRICING_QUEUE is set — tests and dev fall
  // back to inline fire-and-forget so pg-boss tables don't pollute
  // ephemeral test DBs. Shared between onboarding (step-3 trigger)
  // and the operator chat (refresh_pricing_scrape tool).
  const pricingBootstrapEnqueue =
    options.pricingBootstrapEnqueue !== undefined
      ? options.pricingBootstrapEnqueue
      : env.NODE_ENV === 'production' && !env.REEVE_DISABLE_PRICING_QUEUE
        ? buildPricingBootstrapEnqueue(env.DATABASE_URL)
        : undefined;

  app.route(
    '/',
    operatorChatRoutes({
      transport: agentTransport,
      ...(pricingBootstrapEnqueue ? { pricingBootstrapEnqueue } : {}),
    }),
  );

  app.route('/', analystRoutes({ transport: agentTransport }));

  // Software-factory PRD-refinement + architecture-agreement conversation (the
  // front half of the founder's pipeline). Owner-only, no-JS PRG; the
  // factory-analyst agent transport is injected so tests use a scripted
  // transport and never a live API call.
  app.route('/', factoryConversationRoutes({ transport: agentTransport }));

  app.route(
    '/',
    onboardingRoutes({
      transport: agentTransport,
      ...(phoneProvisioner ? { phoneProvisioner } : {}),
      ...(pricingBootstrapEnqueue ? { pricingBootstrapEnqueue } : {}),
    }),
  );

  app.get('/', async (c) => {
    const auth = c.get('auth');
    if (!auth) return c.redirect('/login');
    // Send operators with incomplete onboarding to /onboarding; everyone
    // else goes to the review queue. Onboarding state is created lazily,
    // so first-time signups (no row yet) also route to onboarding.
    const state = await getOnboardingState(auth.tenantId);
    if (!state || !state.completedAt) return c.redirect('/onboarding');
    return c.redirect('/operator/dashboard');
  });

  return app;
}

// Load first-party plugins (TCPA, future ones) before the app picks
// up route handlers — so by the time a request lands, the compliance
// registry already knows about every plugin-supplied component. Top-
// level await keeps the side effect explicit; module consumers see
// the loaded app, not a half-initialized one.
const { bootstrapFirstPartyPlugins } = await import('../plugins/bootstrap.js');
await bootstrapFirstPartyPlugins();

if (env.NODE_ENV !== 'test') {
  registerOperationalDefaults();
  startStackHealthAggregator();
  startContinuousSmoke();
}

export const app = buildApp();

function registerOperationalDefaults(): void {
  installStackAdapters();
  configureAlarmPagerFromEnv();
  configureAlarmTaintClientFromEnv();
  configureAlarmHeartbeatFromEnv();
  registerBatonEventContract();
  registerDefaultCanaryThresholds();
  registerDefaultAlarms();
  // Scram kill-condition registration is best-effort: succeeds if
  // SCRAM_HTTP_URL is set + scram is reachable; logs+continues if not.
  // Auto-fire predicates are deferred to scram ADR-002; V1 conditions
  // are manual-fire only.
  void registerReeveKillConditions();
  // SCRAM_FORCE_READONLY warning so operators see boot mode in logs.
  if (isScramForceReadonly()) {
    logger.warn(
      { scram_force_readonly: true },
      'boot: SCRAM_FORCE_READONLY active — all mutating routes return 503',
    );
  }
}

function startStackHealthAggregator(): void {
  const run = async () => {
    try {
      // GAP-F-008: probe the components that don't observe passively
      // (ledger, sentinel, apprentice, tessera) BEFORE the aggregator
      // pass, so their fresh observations fold into the derived mode the
      // same cycle. Best-effort: a probe failure must not stop the
      // aggregator (pg/baton still observe passively on the request path).
      try {
        await runStackHealthProbe();
      } catch (probeErr) {
        logger.error(
          { err: probeErr instanceof Error ? probeErr.message : String(probeErr) },
          'stack-health.probe_failed',
        );
      }
      await runAggregatorOnce();
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'stack-health.aggregator_failed',
      );
    }
  };

  void run();
  const timer = setInterval(() => void run(), 10_000);
  timer.unref();
}

// Continuous smoke poller. Runs the same /smoke/* checks every 5 min
// in-process. Defensive against silent regressions when no external
// uptime monitor is wired (Baton's reeve-smoke.yaml polls these
// when Baton is deployed; this is the "before Baton" insurance).
function startContinuousSmoke(): void {
  const run = async () => {
    try {
      await runContinuousSmoke();
    } catch (err) {
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'smoke-watch.run_failed',
      );
    }
  };

  // First run after 30s so the registry-populated check has time to
  // see the registries register.
  const initialDelay = setTimeout(() => void run(), 30_000);
  initialDelay.unref();
  const timer = setInterval(() => void run(), 5 * 60_000);
  timer.unref();
}

function defaultOauthProviders(env: ReturnType<typeof loadEnv>): readonly OauthProvider[] {
  const providers: OauthProvider[] = [];
  if (env.GCP_REEVE_OAUTH_CLIENT_ID && env.GCP_REEVE_OAUTH_CLIENT_SECRET) {
    providers.push(
      new GoogleOauthProvider({
        clientId: env.GCP_REEVE_OAUTH_CLIENT_ID,
        clientSecret: env.GCP_REEVE_OAUTH_CLIENT_SECRET,
      }),
    );
  }
  if (env.INTUIT_REEVE_CLIENT_ID && env.INTUIT_REEVE_CLIENT_SECRET) {
    providers.push(
      new IntuitOauthProvider({
        clientId: env.INTUIT_REEVE_CLIENT_ID,
        clientSecret: env.INTUIT_REEVE_CLIENT_SECRET,
      }),
    );
  }
  return providers;
}

function defaultGreetingProvider(): VoicemailGreetingProvider {
  return new DefaultGreetingProvider(async (tenantId) => {
    const t = await getTenantById(tenantId);
    if (!t) {
      // Fall back to a neutral greeting if the tenant lookup fails;
      // the webhook would have rejected an unknown tenant earlier
      // so this should not be reachable in production.
      return { name: 'this business', voiceMode: 'voicemail' };
    }
    return { name: t.name, voiceMode: t.voiceMode };
  });
}

function noopEmailSender(): EmailSender {
  return {
    async send(msg) {
      logger.warn(
        { to: msg.to, subject: msg.subject },
        'no email sender configured (set RESEND_REEVE_API_KEY); message dropped',
      );
    },
  };
}

function buildPhoneProvisioner(
  apiKey: string,
  baseUrl: string,
  signet: SignetClient,
): import('../agents/onboarder.js').PhoneProvisioner {
  return async ({ tenantId, areaCode }) => {
    const client = new RestTelnyxProvisioningClient({ apiKey });
    const result = await provisionTenantNumber({
      tenantId,
      baseUrl,
      ...(areaCode ? { areaCode } : {}),
      client,
      signet,
    });
    return {
      phoneNumber: result.phoneNumber,
      alreadyProvisioned: result.alreadyProvisioned,
    };
  };
}

// Lazy-booted pg-boss instance for sending pricing-bootstrap jobs from
// the web process. We only need send(), not work() — the scheduler
// process is the consumer. boss.start() is called on first enqueue
// and the resulting promise is cached. If start() fails (Postgres
// blip), the next enqueue retries from scratch.
let cachedPricingBoss: Promise<PgBoss> | undefined;
function buildPricingBootstrapEnqueue(
  databaseUrl: string,
): import('../jobs/pricing-bootstrap-from-onboarding.js').PricingBootstrapEnqueue {
  return async (data) => {
    if (!cachedPricingBoss) {
      cachedPricingBoss = (async () => {
        const boss = new PgBoss(databaseUrl);
        boss.on('error', (err) => {
          logger.error({ err }, 'pricing-bootstrap pg-boss sender error');
        });
        await boss.start();
        return boss;
      })().catch((err) => {
        cachedPricingBoss = undefined;
        throw err;
      });
    }
    const boss = await cachedPricingBoss;
    await makeBossEnqueue(boss)(data);
  };
}

function noopAgentTransport(): AgentTransport {
  return {
    async run() {
      logger.warn('no agent transport configured (set ANTHROPIC_API_KEY); using stub response');
      return {
        toolUses: [],
        text: 'Reeve isn’t connected to an LLM in this environment yet — set ANTHROPIC_API_KEY and try again.',
        stopReason: 'end_turn',
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
  };
}

const HEALTH_DB_TIMEOUT_MS = 1500;

// Lightweight DB liveness check for the readiness probe. Uses the auth
// pool because no tenant context is available (and isn't appropriate
// for an operational probe). A hard timeout means a slow or hung
// Postgres still returns a 503 in time for Fly/BetterStack to act,
// rather than the probe timing out at the HTTP layer.
//
// We clearTimeout the timer when the ping wins the race; otherwise the
// rejected timeout becomes an unhandledRejection at HEALTH_DB_TIMEOUT_MS,
// which Sentry would capture as noise on every slow probe.
async function pingDatabase(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const ping = getAuthPool().query('SELECT 1');
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('db ping timed out')), HEALTH_DB_TIMEOUT_MS);
    });
    await Promise.race([ping, timeout]);
    return true;
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'health: db ping failed',
    );
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Single readiness handler used by both /health/ready and /health.
// Public response body is identical for real-DB-down vs injected-down
// (logs distinguish them). Returns 503 when either is true.
async function readinessHandler(c: Context) {
  const injected = isInjectedFailure('health.db_unreachable');
  const dbOk = injected ? false : await pingDatabase();

  // Slice 0.5 — passive observation. Each readiness probe doubles as a
  // pg health heartbeat for the state machine aggregator. Awaited so a
  // dead pg-write surfaces as a logged error rather than a fire-and-
  // forget loss. Don't observe an injected failure — that's a rehearsal
  // and shouldn't taint real component_health rows.
  if (!injected) {
    await recordComponentHealth('pg', dbOk ? 'healthy' : 'unreachable');
  }

  const body = {
    status: dbOk ? 'ok' : 'degraded',
    version: getReeveVersion(),
    env: env.NODE_ENV,
    checks: { db: dbOk ? 'ok' : 'unreachable' },
  } as const;
  if (!dbOk) {
    if (injected) {
      logger.warn('health: readiness probe injected-degraded (admin inject)');
    } else {
      logger.warn('health: readiness probe failed — DB unreachable');
    }
    return c.json(body, 503);
  }
  return c.json(body);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = env.PORT;
  serve({ fetch: app.fetch, port }, (info) => {
    logger.info({ port: info.port }, 'reeve listening');
  });
}
