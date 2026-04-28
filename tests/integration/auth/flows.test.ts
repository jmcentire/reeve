// High-level auth-flow orchestration tests. Uses an in-memory email
// sender so the test body can extract the magic-link token from the
// captured email content.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../../src/adapters/email/memory.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { issueMagicLink } from '../../../src/persistence/magic-links.js';
import { lookupOperatorByEmail } from '../../../src/persistence/operators.js';
import { validateSession } from '../../../src/persistence/sessions.js';
import { type AuthFlows, createAuthFlows } from '../../../src/web/auth/flows.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
import { closeAllPools } from '../_helpers/db-test-fixtures.js';

const VERIFY_BASE = 'http://localhost:8080';

let emailSender: MemoryEmailSender;
let flows: AuthFlows;

beforeEach(() => {
  emailSender = new MemoryEmailSender();
  flows = createAuthFlows({
    emailSender,
    baseUrl: VERIFY_BASE,
  });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'test') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

function extractToken(email: { text: string }): string {
  const match = email.text.match(/token=([A-Za-z0-9_-]+)/);
  if (!match) throw new Error(`no token found in email: ${email.text}`);
  return mustBeDefined(match[1], 'token capture group');
}

describe('signup flow', () => {
  it('issues a magic link and verifying it creates tenant + operator + session', async () => {
    const email = uniqueEmail('signup');
    const result = await flows.startSignup({
      email,
      payload: { businessName: "Bob's Plumbing", displayName: 'Bob' },
    });
    expect(result.accepted).toBe(true);
    expect(result.emailSent).toBe(true);
    const sent = mustBeDefined(emailSender.findLastTo(email), 'magic-link email');
    expect(sent.subject).toMatch(/finish signing up/i);
    const token = extractToken(sent);

    const verify = await flows.verifyToken({ token });
    const v = mustBeDefined(verify, 'verify result');
    expect(v.purpose).toBe('signup');
    expect(v.operator.email).toBe(email);
    expect(v.operator.displayName).toBe('Bob');
    expect(v.tenant.name).toBe("Bob's Plumbing");

    // The session token from verify should be a valid live session.
    const live = await validateSession(v.session.token);
    const liveSession = mustBeDefined(live, 'live session');
    expect(liveSession.operatorId).toBe(v.operator.id);
    expect(liveSession.tenantId).toBe(v.tenant.id);
  });

  it('the magic link cannot be redeemed twice (atomic)', async () => {
    const email = uniqueEmail('signup-once');
    await flows.startSignup({
      email,
      payload: { businessName: 'X', displayName: 'X' },
    });
    const sent = mustBeDefined(emailSender.findLastTo(email));
    const token = extractToken(sent);
    const first = await flows.verifyToken({ token });
    const second = await flows.verifyToken({ token });
    expect(first).not.toBeNull();
    expect(second).toBeNull();
  });

  it('a signup link redeemed after the operator already exists falls through to login', async () => {
    const email = uniqueEmail('signup-then-login');
    await flows.startSignup({
      email,
      payload: { businessName: 'First', displayName: 'First' },
    });
    const firstSent = mustBeDefined(emailSender.findLastTo(email));
    const firstVerify = await flows.verifyToken({ token: extractToken(firstSent) });
    const fv = mustBeDefined(firstVerify);
    expect(fv.purpose).toBe('signup');

    emailSender.reset();
    await flows.startSignup({
      email,
      payload: { businessName: 'Second', displayName: 'Second' },
    });
    const secondSent = mustBeDefined(emailSender.findLastTo(email));
    const secondVerify = await flows.verifyToken({ token: extractToken(secondSent) });
    const sv = mustBeDefined(secondVerify);
    expect(sv.operator.id).toBe(fv.operator.id);
    expect(sv.tenant.id).toBe(fv.tenant.id);
  });
});

describe('login flow', () => {
  it('issues a link for a known email and verifying it creates a session', async () => {
    const email = uniqueEmail('login');
    await flows.startSignup({
      email,
      payload: { businessName: 'Login Test', displayName: 'Login User' },
    });
    const signupSent = mustBeDefined(emailSender.findLastTo(email));
    const signedUp = mustBeDefined(await flows.verifyToken({ token: extractToken(signupSent) }));
    emailSender.reset();

    const loginResult = await flows.startLogin({ email });
    expect(loginResult.emailSent).toBe(true);
    const loginSent = mustBeDefined(emailSender.findLastTo(email));
    const loggedIn = mustBeDefined(await flows.verifyToken({ token: extractToken(loginSent) }));
    expect(loggedIn.purpose).toBe('login');
    expect(loggedIn.operator.id).toBe(signedUp.operator.id);
    expect(loggedIn.tenant.id).toBe(signedUp.tenant.id);
    expect(loggedIn.session.token).not.toBe(signedUp.session.token);
  });

  it('does NOT issue an email for an unknown email (enumeration resistance)', async () => {
    const email = uniqueEmail('unknown');
    const result = await flows.startLogin({ email });
    expect(result.accepted).toBe(true);
    expect(result.emailSent).toBe(false);
    expect(emailSender.findLastTo(email)).toBeUndefined();
  });

  it('returns null verify result for a malformed token', async () => {
    const result = await flows.verifyToken({ token: 'not-a-real-token' });
    expect(result).toBeNull();
  });
});

describe('logout flow', () => {
  it('revokes the session so subsequent validation fails', async () => {
    const email = uniqueEmail('logout');
    await flows.startSignup({
      email,
      payload: { businessName: 'L', displayName: 'L' },
    });
    const sent = mustBeDefined(emailSender.findLastTo(email));
    const verify = mustBeDefined(await flows.verifyToken({ token: extractToken(sent) }));
    expect(await validateSession(verify.session.token)).not.toBeNull();
    await flows.logout(verify.session.sessionId);
    expect(await validateSession(verify.session.token)).toBeNull();
  });
});

describe('cleanup of orphaned magic-link emails', () => {
  it('does not insert an operator when the signup payload is malformed', async () => {
    const email = uniqueEmail('malformed');
    const issued = await issueMagicLink({
      email,
      purpose: 'signup',
      pendingSignupPayload: { displayName: 'No Business' },
    });
    const verify = await flows.verifyToken({ token: issued.token });
    expect(verify).toBeNull();
    expect(await lookupOperatorByEmail(email)).toBeNull();
  });
});
