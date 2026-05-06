// Accept-invite route. The invitee clicks a link in their email
// (`/accept-invite/<token>`) which lands on a small confirm form;
// submitting it creates the operator + opens a session in one
// transaction.
//
// Security model: the token IS the auth. Reeve's auth is passwordless
// (magic-link based); there's no password to set. The token comes from
// the email; clicking the link proves the recipient has access to the
// invited email address. Same trust model as login magic links.
//
// Single-use: `acceptInvite` marks the invite accepted in the same
// transaction as the operator INSERT. A second click on the same link
// finds an accepted invite (status='accepted') and returns the
// "invalid" error page.

import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { logger } from '../../observability/logger.js';
import { appendAuthEvent } from '../../persistence/auth-events.js';
import { appendEvent } from '../../persistence/events.js';
import {
  InviteNotFoundError,
  type OperatorInvite,
  TenantAlreadyHasOwnerError,
  acceptInvite,
  getInviteByToken,
} from '../../persistence/operator-invites.js';
import { createSession } from '../../persistence/sessions.js';
import { getTenantById } from '../../persistence/tenants.js';
import { setSessionCookie } from './cookies.js';

export interface AcceptInviteRoutesConfig {
  readonly secureCookies: boolean;
  readonly sessionMaxAgeMs: number;
}

export function acceptInviteRoutes(config: AcceptInviteRoutesConfig): Hono {
  const app = new Hono();

  app.get('/accept-invite/:token', async (c) => {
    const token = c.req.param('token');
    const invite = await getInviteByToken(token);
    if (!invite) {
      return c.html(<InviteInvalidPage />, 400);
    }
    const tenant = await getTenantById(invite.tenantId);
    return c.html(
      <AcceptInviteForm invite={invite} tenantName={tenant?.name ?? 'a Reeve tenant'} />,
    );
  });

  app.post('/accept-invite/:token', async (c) => {
    const token = c.req.param('token');
    const form = await c.req.formData();
    const displayNameRaw = form.get('display_name')?.toString().trim() ?? '';
    if (!displayNameRaw) {
      const invite = await getInviteByToken(token);
      if (!invite) return c.html(<InviteInvalidPage />, 400);
      const tenant = await getTenantById(invite.tenantId);
      return c.html(
        <AcceptInviteForm
          invite={invite}
          tenantName={tenant?.name ?? 'a Reeve tenant'}
          error="Please enter your name."
        />,
        400,
      );
    }

    try {
      const { operator } = await acceptInvite(token, { displayName: displayNameRaw });
      const session = await createSession({
        operatorId: operator.id,
        tenantId: operator.tenantId,
        ipAddress: clientIp(c),
        userAgent: c.req.header('User-Agent') ?? null,
      });
      await appendEvent(operator.tenantId, {
        eventType: 'operator_accepted_invite',
        actor: `operator:${operator.id}`,
        payload: {
          operator_id: operator.id,
          role: operator.role,
          email: operator.email,
        },
      });
      await appendAuthEvent({
        eventType: 'invite_accepted',
        actor: `operator:${operator.id}`,
        email: operator.email,
        operatorId: operator.id,
        tenantId: operator.tenantId,
        ipAddress: clientIp(c),
        userAgent: c.req.header('User-Agent') ?? null,
      });
      setSessionCookie(c, session.token, {
        secure: config.secureCookies,
        maxAgeMs: config.sessionMaxAgeMs,
      });
      return c.redirect('/operator/dashboard');
    } catch (err) {
      if (err instanceof InviteNotFoundError) {
        return c.html(<InviteInvalidPage />, 400);
      }
      if (err instanceof TenantAlreadyHasOwnerError) {
        return c.html(<InviteInvalidPage reason="This tenant already has an active owner." />, 400);
      }
      logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'accept-invite: unexpected failure',
      );
      return c.html(
        <InviteInvalidPage reason="Something went wrong. Try the link again, or ask the inviter to resend." />,
        500,
      );
    }
  });

  return app;
}

function clientIp(c: { req: { header: (n: string) => string | undefined } }): string | null {
  return (
    c.req.header('cf-connecting-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    c.req.header('x-real-ip') ??
    null
  );
}

// ---- Rendering ----

const AcceptInviteForm: FC<{
  readonly invite: OperatorInvite;
  readonly tenantName: string;
  readonly error?: string;
}> = ({ invite, tenantName, error }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <title>Accept invite · Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-md p-8">
        <h1 class="text-2xl font-semibold">Welcome to {tenantName}.</h1>
        <p class="mt-2 text-sm text-stone-600">
          You've been invited as a <strong>{invite.role}</strong>. Confirm your name and you'll be
          signed in.
        </p>

        {error ? (
          <div class="mt-4 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-900">
            {error}
          </div>
        ) : null}

        <form method="post" class="mt-6 flex flex-col gap-3">
          <label class="text-sm">
            <span class="block text-stone-600">Email</span>
            <input
              type="email"
              value={invite.email}
              disabled
              class="mt-1 w-full rounded border border-stone-300 bg-stone-100 px-3 py-2 text-sm"
            />
          </label>
          <label class="text-sm">
            <span class="block text-stone-600">Your name</span>
            <input
              type="text"
              name="display_name"
              required
              defaultValue={invite.displayName ?? ''}
              autofocus
              class="mt-1 w-full rounded border border-stone-300 bg-white px-3 py-2 text-sm"
            />
          </label>
          <button
            type="submit"
            class="mt-2 rounded bg-stone-900 px-4 py-2 text-sm font-medium text-white hover:bg-stone-800"
          >
            Accept invite & sign in
          </button>
        </form>
      </main>
    </body>
  </html>
);

const InviteInvalidPage: FC<{ readonly reason?: string }> = ({ reason }) => (
  <html lang="en">
    <head>
      <meta charSet="utf-8" />
      <title>Invite invalid · Reeve</title>
      <script src="https://cdn.tailwindcss.com" />
    </head>
    <body class="bg-stone-50 text-stone-900 font-sans">
      <main class="mx-auto max-w-md p-8">
        <h1 class="text-2xl font-semibold">Invite link invalid</h1>
        <p class="mt-2 text-sm text-stone-600">
          {reason ??
            'This invite link is invalid, expired, already used, or has been revoked. Ask whoever invited you to send a fresh link.'}
        </p>
      </main>
    </body>
  </html>
);
