// End-to-end test of the software-factory Phase-4 review + gated-merge surface
// (plan 06 Phase 4). Drives the real Hono app the way a browser with JavaScript
// DISABLED would: magic-link login, then plain GET/POST form requests carrying
// the CSRF token + hidden state, 303-redirecting (PRG). Proves:
//   - the review page renders for the SUBMITTER (capability + gates + actions),
//     needs no client JS, and is 403 for anyone who is not the submitter;
//   - APPROVE (PRG) records the approval; with auto-merge OFF the submission is
//     'approved' and an explicit PROMOTE merges it;
//   - with auto-merge ON, APPROVE promotes automatically.
//
// Uses DATABASE_URL only (the app's normal pool) — never AUTH_DATABASE_URL.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import type { FactoryLockedSpec } from '../../src/domain/factory/types.js';
import type { FactorySodGate } from '../../src/factory/evidence-manifest.js';
import { recordGeneratedModuleManifest } from '../../src/factory/merge-executor.js';
import { computeOracleDigest, generateOracle, measureAdequacy } from '../../src/factory/oracle.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { recordOracle } from '../../src/persistence/factory-oracles.js';
import {
  createSubmission,
  factorySubmissionId,
  getSubmission,
  transitionStatus,
} from '../../src/persistence/factory-submissions.js';
import { lookupOperatorByEmail } from '../../src/persistence/operators.js';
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
  app = buildApp({ emailSender, authFlows: flows, baseUrl: BASE, secureCookies: false });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const GREEN_GATES: readonly FactorySodGate[] = [
  { id: 'check-additive-only', status: 'passed', detail: '0 violations' },
  { id: 'validate-manifest', status: 'passed', detail: 'valid' },
  { id: 'tests', status: 'passed', detail: 'green' },
  { id: 'build', status: 'passed', detail: 'clean' },
];

const uniqueEmail = (label = 'mrg') =>
  `${label}-${Math.random().toString(36).slice(2, 10)}@example.invalid`;

async function signUpOwner(label: string): Promise<{ cookie: string; email: string }> {
  const email = uniqueEmail(label);
  await app.request('/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email,
      business_name: `${label} HVAC`,
      display_name: `${label} Owner`,
    }),
  });
  const sent = mustBeDefined(emailSender.findLastTo(email), 'magic-link email');
  const token = mustBeDefined(sent.text.match(/token=([A-Za-z0-9_-]+)/)?.[1], 'token in email');
  const verifyRes = await app.request(`/auth/verify?token=${encodeURIComponent(token)}`);
  const setCookie = mustBeDefined(verifyRes.headers.get('Set-Cookie'), 'Set-Cookie');
  const m = setCookie.match(/^([^=]+)=([^;]+)/);
  return { cookie: `${mustBeDefined(m?.[1])}=${mustBeDefined(m?.[2])}`, email };
}

// An ADEQUATE locked spec whose acceptance criteria cover the declared surfaces.
const ADEQUATE_SPEC: FactoryLockedSpec = {
  prd: {
    title: 'Suppression list',
    problemStatement: 'Operators need to stop outbound messages to opted-out customers.',
    acceptanceCriteria:
      'A suppressed contact on the suppression list receives no outbound message.\nThe suppression list is editable by the owner.',
    affectedSurface: 'review queue',
    concreteExample: 'The owner adds bob@example.com; a later send to Bob is blocked.',
    additiveScope: 'a new suppression module; no existing behavior changes',
    narrative: 'A per-tenant suppression list the owner curates.',
  },
  architecture: {
    overview: 'A new module with a suppression list surface and a backing table.',
    moduleSurfaces: [
      {
        name: 'Suppression list',
        disposition: 'new',
        description: 'A list of suppressed contacts the owner edits.',
      },
    ],
    dataModelDeltas: [{ change: 'suppression table', detail: 'One row per suppressed contact.' }],
    integrations: [],
    risks: [],
  },
};

// Create a submission owned by the given operator email + freeze its acceptance
// oracle + record its genesis manifest (the module-generated + verified
// precondition). Returns the id.
async function seedReviewable(email: string, tier: 'T0' | 'T2' = 'T0'): Promise<string> {
  const operator = mustBeDefined(await lookupOperatorByEmail(email), 'operator');
  const submission = await createSubmission(operator.tenantId, {
    kind: 'feature_request',
    title: 'Add a suppression list',
    submittedBy: operator.id,
  });
  await transitionStatus(operator.tenantId, submission.id, 'in_demo', 'system:e2e');

  const oracle = generateOracle(ADEQUATE_SPEC);
  const adequacy = measureAdequacy(oracle);
  const oracleDigest = computeOracleDigest(oracle);
  await recordOracle(operator.tenantId, {
    submissionId: submission.id,
    specDigest: oracle.specDigest,
    oracleDigest,
    adequate: adequacy.adequate,
    totalSurfaces: adequacy.totalSurfaces,
    coveredSurfaces: adequacy.coveredSurfaces,
    uncoveredSurfaces: adequacy.uncoveredSurfaces,
    oracle,
    actor: 'system:e2e',
  });

  await recordGeneratedModuleManifest({
    tenantId: operator.tenantId,
    submissionId: submission.id,
    moduleId: 'acme.suppression',
    specDigest: oracle.specDigest,
    oracleDigest,
    oracleAdequate: adequacy.adequate,
    oracleUncoveredSurfaces: adequacy.uncoveredSurfaces,
    moduleTier: tier,
    declaredActionCategories: [],
    gates: GREEN_GATES,
    actor: 'system:e2e',
  });
  return submission.id;
}

function extractCsrf(html: string): string {
  return mustBeDefined(html.match(/name="csrf"\s+value="([^"]+)"/)?.[1], 'csrf token in form');
}

function extractReviewedDigest(html: string): string {
  return mustBeDefined(
    html.match(/name="reviewed_digest"\s+value="([^"]+)"/)?.[1],
    'reviewed_digest in approve form',
  );
}

async function getPage(path: string, cookie: string): Promise<{ status: number; html: string }> {
  const res = await app.request(path, { headers: { Cookie: cookie } });
  return { status: res.status, html: await res.text() };
}

async function postForm(
  path: string,
  cookie: string,
  fields: Record<string, string>,
): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  });
}

describe('factory review + gated merge (no JS)', () => {
  it('redirects unauthenticated visitors to /login', async () => {
    const res = await app.request('/operator/factory/00000000-0000-0000-0000-000000000000/merge');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/login');
  });

  it('renders the review surface for the submitter with capability + gates + actions', async () => {
    const { cookie, email } = await signUpOwner('render');
    const id = await seedReviewable(email);

    const page = await getPage(`/operator/factory/${id}/merge`, cookie);
    expect(page.status).toBe(200);
    // Capability declaration + gate outcomes are present.
    expect(page.html).toMatch(/acme\.suppression/);
    expect(page.html).toMatch(/hermetic gate outcomes/i);
    expect(page.html).toMatch(/Approve/);
    expect(page.html).toMatch(/Request changes/);
    // No-JS: server POST forms, no HTMX / onsubmit.
    expect(page.html).toMatch(/method="post"/);
    expect(page.html).not.toMatch(/hx-(post|get)/);
    expect(page.html).not.toMatch(/onsubmit=/);
  });

  it('is 403 for an owner who is not the submitter', async () => {
    const a = await signUpOwner('owner-a');
    const id = await seedReviewable(a.email);
    const b = await signUpOwner('owner-b'); // different tenant/operator
    const page = await getPage(`/operator/factory/${id}/merge`, b.cookie);
    expect(page.status).toBe(403);
  });

  it('rejects an approve POST with a bad CSRF token (403)', async () => {
    const { cookie, email } = await signUpOwner('csrf');
    const id = await seedReviewable(email);
    const res = await postForm(`/operator/factory/${id}/merge/approve`, cookie, {
      csrf: 'not-a-valid-token',
    });
    expect(res.status).toBe(403);
  });

  it('APPROVE (auto-merge off) → approved; explicit PROMOTE → merged', async () => {
    const { cookie, email } = await signUpOwner('approve');
    const id = await seedReviewable(email);

    const page = await getPage(`/operator/factory/${id}/merge`, cookie);
    const csrf = extractCsrf(page.html);

    const approveRes = await postForm(`/operator/factory/${id}/merge/approve`, cookie, {
      csrf,
      reviewed_digest: extractReviewedDigest(page.html),
    });
    expect(approveRes.status).toBe(303);
    expect(mustBeDefined(approveRes.headers.get('Location'))).toBe(`/operator/factory/${id}/merge`);

    const operator = mustBeDefined(await lookupOperatorByEmail(email));
    expect(
      mustBeDefined(await getSubmission(operator.tenantId, factorySubmissionId(id))).status,
    ).toBe('approved');

    // Explicit promote (toggle is off) → merged.
    const afterApprove = await getPage(`/operator/factory/${id}/merge`, cookie);
    const promoteRes = await postForm(`/operator/factory/${id}/merge/promote`, cookie, {
      csrf: extractCsrf(afterApprove.html),
    });
    expect(promoteRes.status).toBe(303);
    expect(
      mustBeDefined(await getSubmission(operator.tenantId, factorySubmissionId(id))).status,
    ).toBe('merged');

    const merged = await getPage(`/operator/factory/${id}/merge`, cookie);
    expect(merged.html).toMatch(/Promoted/);
  });

  it('auto-merge ON → APPROVE promotes automatically', async () => {
    const { cookie, email } = await signUpOwner('automerge');
    const id = await seedReviewable(email);

    const page = await getPage(`/operator/factory/${id}/merge`, cookie);
    const csrf = extractCsrf(page.html);

    // Turn auto-merge on.
    const toggleRes = await postForm(`/operator/factory/${id}/merge/auto-merge`, cookie, {
      csrf,
      enabled: 'true',
    });
    expect(toggleRes.status).toBe(303);

    // Approve → auto-promote.
    const afterToggle = await getPage(`/operator/factory/${id}/merge`, cookie);
    const approveRes = await postForm(`/operator/factory/${id}/merge/approve`, cookie, {
      csrf: extractCsrf(afterToggle.html),
      reviewed_digest: extractReviewedDigest(afterToggle.html),
    });
    expect(approveRes.status).toBe(303);

    const operator = mustBeDefined(await lookupOperatorByEmail(email));
    expect(
      mustBeDefined(await getSubmission(operator.tenantId, factorySubmissionId(id))).status,
    ).toBe('merged');
  });
});
