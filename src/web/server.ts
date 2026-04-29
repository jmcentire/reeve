import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import type { EmailSender } from '../adapters/email/interface.js';
import { ResendEmailSender } from '../adapters/email/resend.js';
import { AnthropicTransport } from '../adapters/llm/anthropic.js';
import { GoogleOauthProvider } from '../adapters/oauth/google.js';
import type { OauthProvider } from '../adapters/oauth/interface.js';
import { IntuitOauthProvider } from '../adapters/oauth/intuit.js';
import type { PaymentsConnect } from '../adapters/payments/interface.js';
import { StripeConnectAdapter } from '../adapters/payments/stripe-connect.js';
import type { Telephony } from '../adapters/telephony/interface.js';
import { TelnyxAdapter } from '../adapters/telephony/telnyx.js';
import type { AgentTransport } from '../agents/runtime.js';
import { loadEnv } from '../config/env.js';
import { DefaultGreetingProvider, type VoicemailGreetingProvider } from '../jobs/inbound-voice.js';
import { logger } from '../observability/logger.js';
import { captureException, initSentry } from '../observability/sentry.js';
import { getAuthPool } from '../persistence/auth-pool.js';
import { getTenantById } from '../persistence/tenants.js';
import type { SignetClient } from '../signet/interface.js';
import { getSignet } from '../signet/stub.js';
import { R2Storage } from '../storage/r2.js';
import type { ObjectStorage } from '../storage/r2.js';
import { adminInjectRoutes, isInjectedFailure } from './admin/inject.js';
import { type AuthFlows, createAuthFlows } from './auth/flows.js';
import { sessionMiddleware } from './auth/middleware.js';
import { oauthRoutes } from './auth/oauth-routes.js';
import { authRoutes } from './auth/routes.js';
import { stripeRoutes } from './auth/stripe-routes.js';
import { requestLogMiddleware } from './middleware/request-log.js';
import { operatorChatRoutes } from './operator/chat.js';
import { customerRoutes } from './operator/customers.js';
import { reviewQueueRoutes } from './operator/review-queue.js';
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
  readonly signet?: SignetClient;
  readonly oauthProviders?: readonly OauthProvider[];
  readonly agentTransport?: AgentTransport;
  readonly telephony?: Telephony;
  readonly greetingProvider?: VoicemailGreetingProvider;
  readonly storage?: ObjectStorage;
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
  app.use('*', sessionMiddleware);

  // Liveness: process is up. Always 200 unless the runtime is broken
  // enough that the request loop itself can't respond. Fly's liveness
  // probe targets this — restarting on a 200 here would be wrong.
  app.get('/health/live', (c) =>
    c.json({
      status: 'ok',
      version: process.env.npm_package_version ?? '0.0.0',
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
  // pre-launch to verify pager wiring.
  app.get('/health/ready', async (c) => {
    const injected = isInjectedFailure('health.db_unreachable');
    const dbOk = injected ? false : await pingDatabase();
    if (!dbOk) {
      if (injected) {
        logger.warn('health: readiness probe injected-degraded (admin inject)');
      } else {
        logger.warn('health: readiness probe failed — DB unreachable');
      }
      return c.json(
        {
          status: 'degraded',
          version: process.env.npm_package_version ?? '0.0.0',
          env: env.NODE_ENV,
          checks: { db: injected ? 'injected_unreachable' : 'unreachable' },
        },
        503,
      );
    }
    return c.json({
      status: 'ok',
      version: process.env.npm_package_version ?? '0.0.0',
      env: env.NODE_ENV,
      checks: { db: 'ok' },
    });
  });

  // Backwards-compatible alias for /health/ready. Existing monitors and
  // anything that pings /health continue to work; new monitors should
  // target /health/live or /health/ready explicitly.
  app.get('/health', async (c) => {
    const injected = isInjectedFailure('health.db_unreachable');
    const dbOk = injected ? false : await pingDatabase();
    if (!dbOk) {
      return c.json(
        {
          status: 'degraded',
          version: process.env.npm_package_version ?? '0.0.0',
          env: env.NODE_ENV,
          checks: { db: injected ? 'injected_unreachable' : 'unreachable' },
        },
        503,
      );
    }
    return c.json({
      status: 'ok',
      version: process.env.npm_package_version ?? '0.0.0',
      env: env.NODE_ENV,
      checks: { db: 'ok' },
    });
  });

  // Admin inject routes — only registered when ADMIN_INJECT_TOKEN is
  // set. Used pre-launch to deliberately trip alert conditions; clear
  // the token after rehearsal to remove the routes entirely.
  if (env.ADMIN_INJECT_TOKEN) {
    app.route('/', adminInjectRoutes({ token: env.ADMIN_INJECT_TOKEN }));
    logger.warn(
      'admin inject routes ARE REGISTERED — ADMIN_INJECT_TOKEN is set; clear it after rehearsal',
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

  const signet = options.signet ?? getSignet();
  const paymentsConnect =
    options.paymentsConnect ??
    (env.STRIPE_REEVE_SECRET_KEY
      ? new StripeConnectAdapter({ secretKey: env.STRIPE_REEVE_SECRET_KEY })
      : undefined);
  if (paymentsConnect) {
    app.route('/', stripeRoutes({ paymentsConnect, signet, baseUrl }));
  }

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

  app.route('/', reviewQueueRoutes());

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

  // Compliance gateway. Wired only when storage is available — the
  // export and delete flows enumerate R2; without it they'd produce
  // incomplete results.
  if (storage) {
    app.route('/', customerRoutes({ storage }));
  }

  // Webhooks. Wired only when a telephony adapter is configured —
  // the route would otherwise reject every signature.
  const telephony =
    options.telephony ??
    (env.TELNYX_API_KEY
      ? new TelnyxAdapter({
          apiKey: env.TELNYX_API_KEY,
          publicSigningKeyPem: env.TELNYX_PUBLIC_SIGNING_KEY_PEM ?? null,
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
  app.route('/', operatorChatRoutes({ transport: agentTransport }));

  app.get('/', (c) => {
    const auth = c.get('auth');
    if (!auth) return c.redirect('/login');
    return c.redirect('/operator/review-queue');
  });

  return app;
}

export const app = buildApp();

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
async function pingDatabase(): Promise<boolean> {
  try {
    const ping = getAuthPool().query('SELECT 1');
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('db ping timed out')), HEALTH_DB_TIMEOUT_MS),
    );
    await Promise.race([ping, timeout]);
    return true;
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'health: db ping failed',
    );
    return false;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = env.PORT;
  serve({ fetch: app.fetch, port }, (info) => {
    logger.info({ port: info.port }, 'reeve listening');
  });
}
