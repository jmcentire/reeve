// End-to-end pricing-review flow. Drives the same Hono app as production:
// operator signs in, sees a queued propose_pricing_model action, posts
// /approve or /edit, and the activation hook runs — pricing_models
// gets the new active version. The persistence module already has its
// own unit + integration tests; this file proves the wiring through the
// HTTP layer.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import { createAction } from '../../src/persistence/actions.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { getCurrentPricingModel } from '../../src/persistence/pricing-models.js';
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

const uniqueEmail = (label = 'pr') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

async function signUpAndAuthenticate(label: string): Promise<{ cookie: string }> {
  const email = uniqueEmail(label);
  await app.request('/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email,
      business_name: `${label} Co`,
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

async function tenantFromCookie(cookie: string): Promise<string> {
  const { getAuthPool } = await import('../../src/persistence/auth-pool.js');
  const { hashToken } = await import('../../src/web/auth/tokens.js');
  const pool = getAuthPool();
  const value = cookie.split('=')[1] ?? '';
  const hash = hashToken(value);
  const result = await pool.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM operator_sessions WHERE token_hash = $1 AND revoked_at IS NULL',
    [hash],
  );
  return mustBeDefined(result.rows[0]?.tenant_id, 'session tenant');
}

const sampleProposal = (overrides: Record<string, unknown> = {}) => ({
  currency: 'USD',
  entries: [
    {
      serviceName: 'Drain unclog',
      category: null,
      unit: 'flat',
      amountCents: 15_000,
      amountMinCents: null,
      amountMaxCents: null,
      notes: null,
      source: 'website',
    },
  ],
  notes: 'agent-original',
  scrapeUrls: ['https://x.example.com/'],
  invoiceSampleSize: 0,
  modelConfidence: 0.7,
  reasoning: 'fixture',
  ...overrides,
});

describe('pricing review flow end-to-end', () => {
  it('approving a propose_pricing_model action activates the model', async () => {
    const op = await signUpAndAuthenticate('approve-pricing');
    const tenantId = await tenantFromCookie(op.cookie);
    const action = await createAction(tenantId as never, {
      proposedBy: 'pricing',
      actionType: 'propose_pricing_model',
      reviewClass: 'sensitive',
      confidence: 0.7,
      payload: sampleProposal(),
    });

    const res = await app.request(`/operator/actions/${action.id}/approve`, {
      method: 'POST',
      headers: { Cookie: op.cookie, 'HX-Request': 'true' },
    });
    expect(res.status).toBe(200);

    const current = await getCurrentPricingModel(tenantId as never);
    expect(current).not.toBeNull();
    expect(current?.notes).toBe('agent-original');
    expect(current?.entries[0]?.amountCents).toBe(15_000);
    expect(current?.sourceActionId).toBe(action.id);
  });

  it('editing via _payload_json activates the operator-corrected version', async () => {
    const op = await signUpAndAuthenticate('edit-pricing');
    const tenantId = await tenantFromCookie(op.cookie);
    const action = await createAction(tenantId as never, {
      proposedBy: 'pricing',
      actionType: 'propose_pricing_model',
      reviewClass: 'sensitive',
      confidence: 0.7,
      payload: sampleProposal({ notes: 'agent-original' }),
    });

    const corrected = sampleProposal({
      notes: 'operator-corrected',
      entries: [
        {
          serviceName: 'Drain unclog',
          category: null,
          unit: 'flat',
          amountCents: 17_500,
          amountMinCents: null,
          amountMaxCents: null,
          notes: 'rate raised',
          source: 'website',
        },
      ],
    });

    const editRes = await app.request(`/operator/actions/${action.id}/edit`, {
      method: 'POST',
      headers: {
        Cookie: op.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
        'HX-Request': 'true',
      },
      body: new URLSearchParams({ _payload_json: JSON.stringify(corrected) }),
    });
    expect(editRes.status).toBe(200);

    const current = await getCurrentPricingModel(tenantId as never);
    expect(current?.notes).toBe('operator-corrected');
    expect(current?.entries[0]?.amountCents).toBe(17_500);
  });

  it('rejecting a proposal does not activate any model', async () => {
    const op = await signUpAndAuthenticate('reject-pricing');
    const tenantId = await tenantFromCookie(op.cookie);
    const action = await createAction(tenantId as never, {
      proposedBy: 'pricing',
      actionType: 'propose_pricing_model',
      reviewClass: 'sensitive',
      confidence: 0.7,
      payload: sampleProposal(),
    });

    const res = await app.request(`/operator/actions/${action.id}/reject`, {
      method: 'POST',
      headers: { Cookie: op.cookie, 'HX-Request': 'true' },
    });
    expect(res.status).toBe(200);

    const current = await getCurrentPricingModel(tenantId as never);
    expect(current).toBeNull();
  });

  it('rejects an _payload_json that is not a JSON object', async () => {
    const op = await signUpAndAuthenticate('badjson');
    const tenantId = await tenantFromCookie(op.cookie);
    const action = await createAction(tenantId as never, {
      proposedBy: 'pricing',
      actionType: 'propose_pricing_model',
      reviewClass: 'sensitive',
      confidence: 0.7,
      payload: sampleProposal(),
    });

    const editRes = await app.request(`/operator/actions/${action.id}/edit`, {
      method: 'POST',
      headers: {
        Cookie: op.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ _payload_json: '"just a string"' }),
    });
    expect(editRes.status).toBe(400);

    const current = await getCurrentPricingModel(tenantId as never);
    expect(current).toBeNull();
  });

  it('rejects malformed JSON in _payload_json with a 400', async () => {
    const op = await signUpAndAuthenticate('badjsonparse');
    const tenantId = await tenantFromCookie(op.cookie);
    const action = await createAction(tenantId as never, {
      proposedBy: 'pricing',
      actionType: 'propose_pricing_model',
      reviewClass: 'sensitive',
      confidence: 0.7,
      payload: sampleProposal(),
    });

    const editRes = await app.request(`/operator/actions/${action.id}/edit`, {
      method: 'POST',
      headers: {
        Cookie: op.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ _payload_json: '{not json' }),
    });
    expect(editRes.status).toBe(400);
  });
});
