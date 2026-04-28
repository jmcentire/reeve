import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import type { EmailSender } from '../adapters/email/interface.js';
import { ResendEmailSender } from '../adapters/email/resend.js';
import { GoogleOauthProvider } from '../adapters/oauth/google.js';
import type { OauthProvider } from '../adapters/oauth/interface.js';
import { IntuitOauthProvider } from '../adapters/oauth/intuit.js';
import type { PaymentsConnect } from '../adapters/payments/interface.js';
import { StripeConnectAdapter } from '../adapters/payments/stripe-connect.js';
import { loadEnv } from '../config/env.js';
import { logger } from '../observability/logger.js';
import type { SignetClient } from '../signet/interface.js';
import { getSignet } from '../signet/stub.js';
import { type AuthFlows, createAuthFlows } from './auth/flows.js';
import { sessionMiddleware } from './auth/middleware.js';
import { oauthRoutes } from './auth/oauth-routes.js';
import { authRoutes } from './auth/routes.js';
import { stripeRoutes } from './auth/stripe-routes.js';

const env = loadEnv();

export interface BuildAppOptions {
  readonly emailSender?: EmailSender;
  readonly baseUrl?: string;
  readonly secureCookies?: boolean;
  readonly authFlows?: AuthFlows;
  readonly paymentsConnect?: PaymentsConnect;
  readonly signet?: SignetClient;
  readonly oauthProviders?: readonly OauthProvider[];
}

const SESSION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

export function buildApp(options: BuildAppOptions = {}): Hono {
  const app = new Hono();

  const baseUrl = options.baseUrl ?? env.REEVE_BASE_URL;
  const secureCookies = options.secureCookies ?? env.NODE_ENV !== 'development';

  const emailSender =
    options.emailSender ??
    (env.RESEND_API_KEY
      ? new ResendEmailSender({
          apiKey: env.RESEND_API_KEY,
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

  app.use('*', sessionMiddleware);

  app.get('/health', (c) =>
    c.json({
      status: 'ok',
      version: process.env.npm_package_version ?? '0.0.0',
      env: env.NODE_ENV,
    }),
  );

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

  app.get('/', (c) => {
    const auth = c.get('auth');
    if (!auth) return c.redirect('/login');
    return c.html(
      `<!doctype html><html><body style="font-family: ui-sans-serif; max-width: 480px; margin: 48px auto; padding: 0 16px; color: #1c1917;">
<h1 style="font-size: 22px; font-weight: 600;">Welcome, ${escapeHtml(auth.operator.displayName)}</h1>
<p style="color:#57534e">You're signed in.</p>
<form method="post" action="/logout"><button type="submit">Sign out</button></form>
</body></html>`,
    );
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

function noopEmailSender(): EmailSender {
  return {
    async send(msg) {
      logger.warn(
        { to: msg.to, subject: msg.subject },
        'no email sender configured (set RESEND_API_KEY); message dropped',
      );
    },
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = env.PORT;
  serve({ fetch: app.fetch, port }, (info) => {
    logger.info({ port: info.port }, 'reeve listening');
  });
}
