// Session-cookie helpers. The cookie value is the random session token
// itself (256 bits of entropy). It is HttpOnly + SameSite=Lax always, and
// Secure when not in development. We do not need additional cookie signing
// because the token is already unguessable; tampering with the cookie just
// produces a token whose hash matches no row.

import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

export const SESSION_COOKIE_NAME = 'reeve_session';

export interface SessionCookieOptions {
  readonly secure: boolean;
  readonly maxAgeMs: number;
}

export function setSessionCookie(c: Context, token: string, options: SessionCookieOptions): void {
  setCookie(c, SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: options.secure,
    sameSite: 'Lax',
    path: '/',
    maxAge: Math.floor(options.maxAgeMs / 1000),
  });
}

export function clearSessionCookie(c: Context, secure: boolean): void {
  deleteCookie(c, SESSION_COOKIE_NAME, {
    httpOnly: true,
    secure,
    sameSite: 'Lax',
    path: '/',
  });
}

export function readSessionCookie(c: Context): string | undefined {
  return getCookie(c, SESSION_COOKIE_NAME);
}
