// HTTP routes for the auth flow. Server-rendered HTML pages for /signup,
// /login, and the post-email "we sent you a link" confirmation. The
// /auth/verify endpoint handles the GET from the email link itself.

import { Hono } from 'hono';
import { clearSessionCookie, setSessionCookie } from './cookies.js';
import type { AuthFlows } from './flows.js';
import { requireAuth } from './middleware.js';

export interface AuthRoutesConfig {
  readonly flows: AuthFlows;
  readonly secureCookies: boolean;
  readonly sessionMaxAgeMs: number;
}

export function authRoutes(config: AuthRoutesConfig): Hono {
  const app = new Hono();

  // GET /signup — server-rendered signup form
  app.get('/signup', (c) => {
    return c.html(renderSignupForm());
  });

  // POST /signup — validates input, kicks off magic-link issuance
  app.post('/signup', async (c) => {
    const form = await c.req.formData();
    const email = (form.get('email') ?? '').toString().trim().toLowerCase();
    const businessName = (form.get('business_name') ?? '').toString().trim();
    const displayName = (form.get('display_name') ?? '').toString().trim();
    const timezoneRaw = (form.get('timezone') ?? '').toString().trim();

    const errors: string[] = [];
    if (!isPlausibleEmail(email)) errors.push('Please enter a valid email address.');
    if (!businessName) errors.push('Business name is required.');
    if (!displayName) errors.push('Your name is required.');

    if (errors.length > 0) {
      return c.html(
        renderSignupForm({ values: { email, businessName, displayName }, errors }),
        400,
      );
    }

    const payload = timezoneRaw
      ? { businessName, displayName, timezone: timezoneRaw }
      : { businessName, displayName };
    await config.flows.startSignup({
      email,
      payload,
      ipAddress: clientIp(c),
    });

    return c.html(renderEmailSentPage(email));
  });

  // GET /login — server-rendered login form
  app.get('/login', (c) => {
    return c.html(renderLoginForm());
  });

  // POST /login — validates email, kicks off magic-link issuance
  app.post('/login', async (c) => {
    const form = await c.req.formData();
    const email = (form.get('email') ?? '').toString().trim().toLowerCase();
    if (!isPlausibleEmail(email)) {
      return c.html(
        renderLoginForm({ values: { email }, errors: ['Please enter a valid email.'] }),
        400,
      );
    }
    await config.flows.startLogin({ email, ipAddress: clientIp(c) });
    return c.html(renderEmailSentPage(email));
  });

  // GET /auth/verify?token=... — redeems the magic link
  app.get('/auth/verify', async (c) => {
    const token = c.req.query('token');
    if (!token) return c.html(renderVerifyError('Missing token.'), 400);

    const result = await config.flows.verifyToken({
      token,
      ipAddress: clientIp(c),
      userAgent: c.req.header('User-Agent') ?? null,
    });
    if (!result)
      return c.html(renderVerifyError('Link is invalid, expired, or already used.'), 400);

    setSessionCookie(c, result.session.token, {
      secure: config.secureCookies,
      maxAgeMs: config.sessionMaxAgeMs,
    });
    return c.redirect('/');
  });

  // POST /logout — revokes the current session
  app.post('/logout', async (c) => {
    const auth = requireAuth(c);
    if (auth instanceof Response) return auth;
    await config.flows.logout(auth.session.id);
    clearSessionCookie(c, config.secureCookies);
    return c.redirect('/login');
  });

  return app;
}

function clientIp(c: { req: { header: (n: string) => string | undefined } }): string | null {
  // Best-effort IP extraction. In production behind Cloudflare/Fly we'd use
  // a proxy header; behind nothing we use Forwarded / X-Forwarded-For.
  return (
    c.req.header('cf-connecting-ip') ??
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
    c.req.header('x-real-ip') ??
    null
  );
}

function isPlausibleEmail(s: string): boolean {
  // RFC 5321 says ~320 chars; anything past that is bogus.
  if (!s || s.length > 320) return false;
  const at = s.indexOf('@');
  if (at <= 0 || at === s.length - 1) return false;
  if (s.indexOf('@', at + 1) !== -1) return false;
  return s.indexOf('.', at) > at;
}

interface SignupFormValues {
  readonly email?: string;
  readonly businessName?: string;
  readonly displayName?: string;
}

function renderSignupForm(opts: { values?: SignupFormValues; errors?: string[] } = {}): string {
  const v = opts.values ?? {};
  const errors = opts.errors ?? [];
  return layout(
    'Sign up · Reeve',
    `<h1>Get started with Reeve</h1>
<p style="color:#57534e;line-height:1.5">
  Reeve answers your phone, drafts replies to your inbox, and queues every action for your approval until you trust it.
  Setup takes about 20 minutes — at the end you'll have a working number customers can call.
</p>
<p style="color:#57534e;line-height:1.5;margin-top:8px">
  Tell us how to reach you. We'll send a sign-in link; click it and Reeve walks you through setup as a conversation.
</p>
${renderErrors(errors)}
<form method="post" action="/signup" style="display:flex;flex-direction:column;gap:14px;margin-top:16px">
  <label>Email <input type="email" name="email" required value="${escapeHtml(v.email ?? '')}" autocomplete="email" /></label>
  <label>Business name <input type="text" name="business_name" required value="${escapeHtml(v.businessName ?? '')}" autocomplete="organization" placeholder="Acme Plumbing" /></label>
  <label>Your name <input type="text" name="display_name" required value="${escapeHtml(v.displayName ?? '')}" autocomplete="name" /></label>
  <label>Timezone (optional) <input type="text" name="timezone" placeholder="America/Chicago" autocomplete="off" /></label>
  <button type="submit">Email me my onboarding link</button>
</form>
<p style="color:#a8a29e;font-size:14px;margin-top:24px">Already have an account? <a href="/login">Sign in</a>.</p>`,
  );
}

function renderLoginForm(opts: { values?: { email?: string }; errors?: string[] } = {}): string {
  const v = opts.values ?? {};
  const errors = opts.errors ?? [];
  return layout(
    'Sign in · Reeve',
    `<h1>Sign in</h1>
${renderErrors(errors)}
<form method="post" action="/login" style="display:flex;flex-direction:column;gap:14px;margin-top:16px">
  <label>Email <input type="email" name="email" required value="${escapeHtml(v.email ?? '')}" /></label>
  <button type="submit">Send sign-in link</button>
</form>
<p style="color:#a8a29e;font-size:14px;margin-top:24px">No account yet? <a href="/signup">Sign up</a>.</p>`,
  );
}

function renderEmailSentPage(email: string): string {
  return layout(
    'Check your email · Reeve',
    `<h1>Check your email</h1>
<p style="line-height:1.5">
  If <strong>${escapeHtml(email)}</strong> is on file, a sign-in link is on its way.
  Click it to land in Reeve — first-time arrivals start the onboarding conversation;
  returning operators land in their review queue.
</p>
<p style="color:#57534e;font-size:14px;margin-top:12px">
  The link expires in 15 minutes and can only be used once.
  No email after a minute? Check spam or <a href="/login">request another</a>.
</p>`,
  );
}

function renderVerifyError(message: string): string {
  return layout(
    'Sign-in failed · Reeve',
    `<h1>Sign-in failed</h1>
<p>${escapeHtml(message)}</p>
<p><a href="/login">Try again</a>.</p>`,
  );
}

function renderErrors(errors: string[]): string {
  if (errors.length === 0) return '';
  const items = errors.map((e) => `<li>${escapeHtml(e)}</li>`).join('');
  return `<ul style="color:#b91c1c;list-style:disc;padding-left:20px;margin-top:8px">${items}</ul>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function layout(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: ui-sans-serif, system-ui, sans-serif; max-width: 480px; margin: 48px auto; padding: 0 16px; color: #1c1917; background: #fafaf9; }
  h1 { font-size: 22px; font-weight: 600; margin: 0 0 8px; }
  label { display: flex; flex-direction: column; gap: 4px; font-size: 14px; color: #44403c; }
  input { padding: 8px 10px; border: 1px solid #d6d3d1; border-radius: 6px; font-size: 14px; background: white; }
  button { background: #1c1917; color: #fafaf9; border: 0; padding: 10px 16px; border-radius: 6px; cursor: pointer; font-size: 14px; }
  a { color: #1c1917; }
</style>
</head><body>${body}</body></html>`;
}
