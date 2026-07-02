// End-to-end test of the operator review queue. Drives the same Hono
// app as production, mints a real session via the auth flow, then
// exercises the GET/list, approve, reject, and edit endpoints.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import { createAction } from '../../src/persistence/actions.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { buildApp } from '../../src/web/server.js';
import { mustBeDefined } from '../_helpers/assertions.js';
import { closeAllPools } from '../integration/_helpers/db-test-fixtures.js';

const BASE = 'http://localhost:8080';

let emailSender: MemoryEmailSender;
let app: ReturnType<typeof buildApp>;

beforeAll(() => {
  emailSender = new MemoryEmailSender();
  const flows = createAuthFlows({ emailSender, baseUrl: BASE });
  app = buildApp({
    emailSender,
    authFlows: flows,
    baseUrl: BASE,
    secureCookies: false,
  });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const uniqueEmail = (label = 'rq') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

async function signUpAndAuthenticate(label: string): Promise<{ cookie: string }> {
  const email = uniqueEmail(label);
  await app.request('/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email,
      business_name: `${label} Plumbing`,
      display_name: `${label} Operator`,
    }),
  });
  const sent = mustBeDefined(emailSender.findLastTo(email), 'magic-link email');
  const tokenMatch = sent.text.match(/token=([A-Za-z0-9_-]+)/);
  const token = mustBeDefined(tokenMatch?.[1], 'token in email');

  const verifyRes = await app.request(`/auth/verify?token=${encodeURIComponent(token)}`);
  const setCookie = mustBeDefined(verifyRes.headers.get('Set-Cookie'), 'Set-Cookie');
  const m = setCookie.match(/^([^=]+)=([^;]+)/);
  const cookieName = mustBeDefined(m?.[1]);
  const cookieValue = mustBeDefined(m?.[2]);

  return { cookie: `${cookieName}=${cookieValue}` };
}

describe('review queue end-to-end', () => {
  it('GET /operator/review-queue without auth redirects to /login', async () => {
    const res = await app.request('/operator/review-queue');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/login');
  });

  it('renders an empty queue page for a fresh operator', async () => {
    const op = await signUpAndAuthenticate('empty');
    const res = await app.request('/operator/review-queue', {
      headers: { Cookie: op.cookie },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/Review queue/);
    expect(html).toMatch(/Nothing pending/i);
  });

  it('lists a pending action and renders its draft contents', async () => {
    const op = await signUpAndAuthenticate('list');
    const session = await sessionFromCookie(op.cookie);
    const action = await createAction(session.tenantId as never, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: {
        to: 'bob@cust.example',
        subject: 'Re: Need a plumber',
        body: 'Got it, Bob — I can come Tuesday at 2.',
      },
      rationale: {
        hypervisor_decision: 'queue',
        hypervisor_reason: 'phase 1 queues every action',
        agent_reasoning: 'customer described a leaking sink',
      },
    });
    const res = await app.request('/operator/review-queue', {
      headers: { Cookie: op.cookie },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Re: Need a plumber');
    expect(html).toContain('I can come Tuesday at 2');
    expect(html).toContain(`/operator/actions/${action.id}/approve`);
    expect(html).toContain(`/operator/actions/${action.id}/reject`);
    expect(html).toContain('standard');
  });

  // HTMX path (HX-Request present): the endpoint returns the resolved-state card
  // fragment to swap in place. The no-JS path is proven separately below.
  it('approves a pending action via POST /approve and returns the resolved card (htmx)', async () => {
    const op = await signUpAndAuthenticate('approve');
    const session = await sessionFromCookie(op.cookie);
    const action = await createAction(session.tenantId as never, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { to: 'a@b.example', subject: 'hi', body: 'x' },
    });
    const res = await app.request(`/operator/actions/${action.id}/approve`, {
      method: 'POST',
      headers: { Cookie: op.cookie, 'HX-Request': 'true' },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    // fragment (not a redirect): the resolved card carries the outcome + anchor id
    expect(html).toContain('approved');
    expect(html).toContain(`action-${action.id}`);
  });

  it('rejects a pending action via POST /reject and returns a fragment (htmx)', async () => {
    const op = await signUpAndAuthenticate('reject');
    const session = await sessionFromCookie(op.cookie);
    const action = await createAction(session.tenantId as never, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { to: 'a@b.example', subject: 'hi', body: 'x' },
    });
    const res = await app.request(`/operator/actions/${action.id}/reject`, {
      method: 'POST',
      headers: { Cookie: op.cookie, 'HX-Request': 'true' },
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('rejected');
  });

  // NO-JS PATH (crux): a plain native <form> submit carries NO HX-Request header.
  // The endpoint performs the same mutation and 303-redirects back to the queue
  // (Post/Redirect/Get) — proving the review queue operates fully with JS off.
  it('no-JS: POST /approve without HX-Request performs the approval and 303-redirects', async () => {
    const op = await signUpAndAuthenticate('nojs-approve');
    const session = await sessionFromCookie(op.cookie);
    const action = await createAction(session.tenantId as never, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { to: 'a@b.example', subject: 'hi', body: 'x' },
    });
    const res = await app.request(`/operator/actions/${action.id}/approve`, {
      method: 'POST',
      headers: { Cookie: op.cookie }, // no HX-Request: a native form submit
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/operator/review-queue');
    // the mutation really happened: the action has left the pending queue.
    const queue = await app.request('/operator/review-queue', { headers: { Cookie: op.cookie } });
    expect(queue.status).toBe(200);
    expect(await queue.text()).toMatch(/Nothing pending/i);
  });

  it('no-JS: POST /reject without HX-Request performs the rejection and 303-redirects', async () => {
    const op = await signUpAndAuthenticate('nojs-reject');
    const session = await sessionFromCookie(op.cookie);
    const action = await createAction(session.tenantId as never, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { to: 'a@b.example', subject: 'hi', body: 'x' },
    });
    const res = await app.request(`/operator/actions/${action.id}/reject`, {
      method: 'POST',
      headers: { Cookie: op.cookie }, // no HX-Request
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/operator/review-queue');
    const queue = await app.request('/operator/review-queue', { headers: { Cookie: op.cookie } });
    expect(await queue.text()).toMatch(/Nothing pending/i);
  });

  // NO-JS EDIT FLOW (the restored capability): the operator must be able to edit
  // the agent's draft before approving it, with JS off. GET /edit-form (no
  // HX-Request) returns a FULL editable page; POST /edit (no HX-Request) applies
  // the edit and 303-redirects to the queue.
  it('no-JS: GET /edit-form renders a full editable page and POST /edit applies + 303-redirects', async () => {
    const op = await signUpAndAuthenticate('nojs-edit');
    const session = await sessionFromCookie(op.cookie);
    const action = await createAction(session.tenantId as never, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { to: 'a@b.example', subject: 'orig subj', body: 'orig body' },
    });

    // GET /edit-form with NO HX-Request → a FULL page (Shell + editable form),
    // not a bare fragment: the draft body is in a Textarea and the form posts to /edit.
    const formRes = await app.request(`/operator/actions/${action.id}/edit-form`, {
      headers: { Cookie: op.cookie },
    });
    expect(formRes.status).toBe(200);
    const formHtml = await formRes.text();
    expect(formHtml).toContain('<html lang="en">'); // a full page, not a fragment
    expect(formHtml).toContain('Edit draft');
    expect(formHtml).toContain('orig body'); // the draft body, editable in the Textarea
    expect(formHtml).toContain(`/operator/actions/${action.id}/edit`); // form → /edit

    // POST /edit with NO HX-Request → apply the edit, then 303 back to the queue.
    const editRes = await app.request(`/operator/actions/${action.id}/edit`, {
      method: 'POST',
      headers: { Cookie: op.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        to: 'a@b.example',
        subject: 'edited subj',
        body: 'edited body that is final',
      }),
    });
    expect(editRes.status).toBe(303);
    expect(editRes.headers.get('Location')).toBe('/operator/review-queue');
    // the edit applied: the action left the pending queue.
    const queue = await app.request('/operator/review-queue', { headers: { Cookie: op.cookie } });
    expect(await queue.text()).toMatch(/Nothing pending/i);
  });

  it('serves the edit form on GET /edit-form and accepts the edited body via POST /edit', async () => {
    const op = await signUpAndAuthenticate('edit');
    const session = await sessionFromCookie(op.cookie);
    const action = await createAction(session.tenantId as never, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { to: 'a@b.example', subject: 'orig subj', body: 'orig body' },
    });
    const formRes = await app.request(`/operator/actions/${action.id}/edit-form`, {
      headers: { Cookie: op.cookie },
    });
    expect(formRes.status).toBe(200);
    const formHtml = await formRes.text();
    expect(formHtml).toContain('orig subj');
    expect(formHtml).toContain('orig body');
    expect(formHtml).toContain(`/operator/actions/${action.id}/edit`);

    const editRes = await app.request(`/operator/actions/${action.id}/edit`, {
      method: 'POST',
      headers: {
        Cookie: op.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'HX-Request': 'true',
      },
      body: new URLSearchParams({
        to: 'a@b.example',
        subject: 'edited subj',
        body: 'edited body that is final',
      }),
    });
    expect(editRes.status).toBe(200);
    const editHtml = await editRes.text();
    expect(editHtml).toContain('edited');
  });

  it('returns 409 when approving an already-decided action', async () => {
    const op = await signUpAndAuthenticate('twice');
    const session = await sessionFromCookie(op.cookie);
    const action = await createAction(session.tenantId as never, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { to: 'a@b.example', subject: 'hi', body: 'x' },
    });
    const ok = await app.request(`/operator/actions/${action.id}/approve`, {
      method: 'POST',
      headers: { Cookie: op.cookie, 'HX-Request': 'true' },
    });
    expect(ok.status).toBe(200);
    const conflict = await app.request(`/operator/actions/${action.id}/approve`, {
      method: 'POST',
      headers: { Cookie: op.cookie, 'HX-Request': 'true' },
    });
    expect(conflict.status).toBe(409);
  });

  it('does not reveal one tenants action to another tenants operator', async () => {
    const a = await signUpAndAuthenticate('iso-a');
    const b = await signUpAndAuthenticate('iso-b');
    const sessionA = await sessionFromCookie(a.cookie);
    const action = await createAction(sessionA.tenantId as never, {
      proposedBy: 'receptionist',
      actionType: 'send_email_reply',
      reviewClass: 'standard',
      confidence: 0.7,
      payload: { to: 'a@b.example', subject: 'secret', body: 'tenant A only' },
    });
    // Tenant B's operator should not be able to read or approve A's action.
    const detailRes = await app.request(`/operator/actions/${action.id}`, {
      headers: { Cookie: b.cookie },
    });
    expect(detailRes.status).toBe(404);

    const approveRes = await app.request(`/operator/actions/${action.id}/approve`, {
      method: 'POST',
      headers: { Cookie: b.cookie },
    });
    // 404 because the route now pre-fetches the action and returns
    // NotFoundFragment when RLS hides it — semantically the same
    // protection as the GET above (the action does not exist *for B*).
    expect(approveRes.status).toBe(404);
  });
});

async function sessionFromCookie(cookie: string): Promise<{ tenantId: string }> {
  // The session cookie's value hashes (SHA-256) to the row in
  // operator_sessions. We need the tenant_id to seed actions for the
  // tests below, so we look it up directly using the auth pool.
  const { getAuthPool } = await import('../../src/persistence/auth-pool.js');
  const { hashToken } = await import('../../src/web/auth/tokens.js');
  const pool = getAuthPool();
  const value = cookie.split('=')[1] ?? '';
  const hash = hashToken(value);
  const result = await pool.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM operator_sessions WHERE token_hash = $1 AND revoked_at IS NULL',
    [hash],
  );
  const row = result.rows[0];
  if (!row) throw new Error('no session for cookie');
  return { tenantId: row.tenant_id };
}
