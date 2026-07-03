// OpenAPI contract test — the REAL reeve Hono app vs the hand-maintained spec
// at docs/openapi/reeve.yaml.
//
// Purpose: keep the hand-maintained spec HONEST against the actual routes. The
// spec is the contract the factory-demo substrate + cross-service harnesses mock
// against (and that the openapi mock in src/testing/openapi-mock.ts serves from),
// so silent drift between reeve.yaml and the live routes would poison every
// consumer. This test hits a representative subset of documented operations and
// asserts, per operation, that the live response's STATUS + CONTENT-TYPE match
// the spec and — for JSON responses — that the body validates against the spec's
// JSON Schema (OpenAPI 3.1 = JSON Schema 2020-12) via Ajv2020 + ajv-formats.
//
// Real Postgres (registerTestHooks) for the endpoints that touch the DB
// (health/ready, smoke, the booking slug lookup); the DB-free ones ride the same
// in-process app. No DB is mocked — that is a hard project rule.

import addFormatsImport from 'ajv-formats';
import { Ajv2020, type AnySchema, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../src/adapters/email/memory.js';
import { StripeBillingAdapter } from '../../src/adapters/payments/stripe-billing.js';
import type { AgentTransport, AgentTurnArgs, AgentTurnResult } from '../../src/agents/runtime.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { type OpenApiSpec, loadReeveOpenApiSpec } from '../../src/testing/openapi-mock.js';
import { createAuthFlows } from '../../src/web/auth/flows.js';
import { buildApp } from '../../src/web/server.js';
import { closeAllPools, registerTestHooks } from './_helpers/db-test-fixtures.js';

registerTestHooks();

const BASE = 'http://localhost:8099';
const SPEC_ID = 'https://reeve.tools/openapi';

const spec: OpenApiSpec = loadReeveOpenApiSpec();

// Register the whole spec once; validators resolve by JSON pointer into it, so
// $ref: '#/components/schemas/*' inside a response schema resolves correctly.
// ajv-formats is a CJS module whose default export NodeNext types as a
// namespace (not the callable it is at runtime, verified under esbuild/vitest);
// cast to the real signature.
const addFormats = addFormatsImport as unknown as (ajv: Ajv2020) => unknown;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(spec as unknown as AnySchema, SPEC_ID);

function pointerEscape(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

// Compile/fetch the ajv validator for the JSON schema the spec assigns to a
// given operation response. A missing schema throws — itself a drift signal
// (the spec claims a JSON body the operation is being asserted to return).
function jsonValidatorFor(path: string, method: string, status: number): ValidateFunction {
  const ref =
    `${SPEC_ID}#/paths/${pointerEscape(path)}/${method}` +
    `/responses/${status}/content/${pointerEscape('application/json')}/schema`;
  const validate = ajv.getSchema(ref);
  if (!validate) {
    throw new Error(
      `spec has no application/json schema at ${method.toUpperCase()} ${path} → ${status}`,
    );
  }
  return validate as ValidateFunction;
}

function formatErrors(errors: ErrorObject[] | null | undefined): string {
  return (errors ?? []).map((e) => `${e.instancePath || '<root>'} ${e.message ?? ''}`).join('; ');
}

interface ContractExpectation {
  readonly res: Response;
  // OpenAPI path template (e.g. '/book/{slug}') — the key in spec.paths.
  readonly path: string;
  // Lowercase HTTP method, as it appears under the path in the spec.
  readonly method: string;
  readonly allowedStatuses: readonly number[];
  // Substring the content-type must contain, or null when no body is expected
  // (204 / bare redirect).
  readonly contentType: string | null;
  readonly validateJson: boolean;
}

async function assertContract(exp: ContractExpectation): Promise<void> {
  expect(exp.allowedStatuses).toContain(exp.res.status);

  const contentType = exp.res.headers.get('content-type');
  if (exp.contentType !== null) {
    expect(contentType ?? '').toContain(exp.contentType);
  }

  if (exp.validateJson) {
    const body: unknown = await exp.res.json();
    const validate = jsonValidatorFor(exp.path, exp.method, exp.res.status);
    const ok = validate(body) as boolean;
    // Surface the concrete schema violation so a drift failure is diagnosable.
    expect(
      ok,
      `${exp.method.toUpperCase()} ${exp.path} ${exp.res.status}: ${formatErrors(validate.errors)}`,
    ).toBe(true);
  }
}

class StubTransport implements AgentTransport {
  async run(_args: AgentTurnArgs): Promise<AgentTurnResult> {
    void _args;
    return {
      toolUses: [],
      text: 'ok',
      stopReason: 'end_turn',
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  }
}

let app: ReturnType<typeof buildApp>;

beforeAll(() => {
  const emailSender = new MemoryEmailSender();
  app = buildApp({
    emailSender,
    authFlows: createAuthFlows({ emailSender, baseUrl: BASE }),
    baseUrl: BASE,
    secureCookies: false,
    agentTransport: new StubTransport(),
    // A CONFIGURED platform-billing adapter so the stripe-billing webhook
    // reaches the SIGNATURE check and returns the documented 401 (invalid
    // signature) rather than the not-configured 503. The dummy secret can
    // never verify a bogus signature — which is exactly the bad-signature path
    // the contract asserts.
    platformBilling: new StripeBillingAdapter({
      secretKey: 'sk_test_reeve_contract',
      webhookSecret: 'whsec_reeve_contract',
    }),
  });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('OpenAPI contract: reeve.yaml vs live routes', () => {
  it('GET /health/live → 200 LivenessBody', async () => {
    const res = await app.request('/health/live');
    await assertContract({
      res,
      path: '/health/live',
      method: 'get',
      allowedStatuses: [200],
      contentType: 'application/json',
      validateJson: true,
    });
  });

  it('GET /health/ready → 200 ReadinessBody (real Postgres)', async () => {
    const res = await app.request('/health/ready');
    await assertContract({
      res,
      path: '/health/ready',
      method: 'get',
      allowedStatuses: [200],
      contentType: 'application/json',
      validateJson: true,
    });
  });

  it('GET /v1/about → 200 AboutBody', async () => {
    const res = await app.request('/v1/about');
    await assertContract({
      res,
      path: '/v1/about',
      method: 'get',
      allowedStatuses: [200],
      contentType: 'application/json',
      validateJson: true,
    });
  });

  it('GET /smoke/audit-chain-intact → 200|503 SmokeBody', async () => {
    const res = await app.request('/smoke/audit-chain-intact');
    await assertContract({
      res,
      path: '/smoke/audit-chain-intact',
      method: 'get',
      // Healthy in a migrated test DB, but 503 is an equally-documented
      // SmokeBody — accept either and validate the shape for whichever landed.
      allowedStatuses: [200, 503],
      contentType: 'application/json',
      validateJson: true,
    });
  });

  it('GET /book/{unknown slug} → 404 text/html', async () => {
    const res = await app.request(
      `/book/contract-missing-${Math.random().toString(36).slice(2, 8)}`,
    );
    await assertContract({
      res,
      path: '/book/{slug}',
      method: 'get',
      allowedStatuses: [404],
      contentType: 'text/html',
      validateJson: false,
    });
  });

  it('POST /webhooks/stripe-billing with a bad signature → 401 WebhookError', async () => {
    const res = await app.request('/webhooks/stripe-billing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 't=1,v1=deadbeef' },
      body: JSON.stringify({ id: 'evt_contract_test', type: 'customer.subscription.updated' }),
    });
    await assertContract({
      res,
      path: '/webhooks/stripe-billing',
      method: 'post',
      allowedStatuses: [401],
      contentType: 'application/json',
      validateJson: true,
    });
  });

  it('OPTIONS /demo-chat → 204 CORS preflight (no body)', async () => {
    const res = await app.request('/demo-chat', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://reeve.tools',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,x-reeve-session-id',
      },
    });
    await assertContract({
      res,
      path: '/demo-chat',
      method: 'options',
      allowedStatuses: [204],
      contentType: null,
      validateJson: false,
    });
  });
});
