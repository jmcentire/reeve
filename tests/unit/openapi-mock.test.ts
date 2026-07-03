// Unit test for the spec-driven mock (src/testing/openapi-mock.ts). No DB, no
// real app — it boots buildMockApp() and asserts the mock serves spec-shaped
// responses: the documented status + content-type, and — for JSON — a body that
// validates against the spec's own JSON Schema. This is the guard that keeps the
// MOCK honest against reeve.yaml (the contract test keeps the SPEC honest against
// the live routes; together they close the loop).

import addFormatsImport from 'ajv-formats';
import { Ajv2020, type AnySchema, type ValidateFunction } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  type OpenApiSpec,
  buildMockApp,
  exampleFromSchema,
  loadReeveOpenApiSpec,
} from '../../src/testing/openapi-mock.js';

const SPEC_ID = 'https://reeve.tools/openapi';
const spec: OpenApiSpec = loadReeveOpenApiSpec();

// ajv-formats is a CJS module whose default export NodeNext types as a
// namespace (not the callable it is at runtime); cast to the real signature.
const addFormats = addFormatsImport as unknown as (ajv: Ajv2020) => unknown;
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(spec as unknown as AnySchema, SPEC_ID);

function pointerEscape(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function schemaValidator(path: string, method: string, status: number): ValidateFunction {
  const ref =
    `${SPEC_ID}#/paths/${pointerEscape(path)}/${method}` +
    `/responses/${status}/content/${pointerEscape('application/json')}/schema`;
  const validate = ajv.getSchema(ref);
  if (!validate) throw new Error(`no schema at ${method} ${path} ${status}`);
  return validate as ValidateFunction;
}

const app = buildMockApp(spec);

describe('openapi mock — serves spec-shaped responses', () => {
  it('GET /health/live → 200 JSON validating LivenessBody', async () => {
    const res = await app.request('/health/live');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('x-reeve-mock')).toBe('1');
    const body = (await res.json()) as { status: unknown; version: unknown };
    expect(schemaValidator('/health/live', 'get', 200)(body)).toBe(true);
    // The const in the schema is honored, not a generic placeholder.
    expect(body.status).toBe('ok');
    expect(typeof body.version).toBe('string');
  });

  it('GET /v1/about → 200 JSON validating AboutBody', async () => {
    const res = await app.request('/v1/about');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { component: unknown };
    expect(schemaValidator('/v1/about', 'get', 200)(body)).toBe(true);
    expect(body.component).toBe('reeve');
  });

  it('GET /book/{slug} → 200 text/html', async () => {
    const res = await app.request('/book/acme');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
  });

  it('POST /demo-chat → 200 JSON validating DemoChatReply', async () => {
    const res = await app.request('/demo-chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hello' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(schemaValidator('/demo-chat', 'post', 200)(body)).toBe(true);
  });

  it('OPTIONS /demo-chat → 204 with no body', async () => {
    const res = await app.request('/demo-chat', { method: 'OPTIONS' });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
  });

  it('POST /book/{slug} → 303 with a Location header (redirect flow)', async () => {
    const res = await app.request('/book/acme', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'name=Jane',
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBeTruthy();
  });

  it('undocumented path → 404 JSON', async () => {
    const res = await app.request('/definitely/not/in/the/spec');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
  });
});

describe('openapi mock — exampleFromSchema', () => {
  it('honors const / enum / format over type defaults', () => {
    expect(exampleFromSchema({ const: 'ok' }, spec)).toBe('ok');
    expect(exampleFromSchema({ enum: ['a', 'b'] }, spec)).toBe('a');
    expect(exampleFromSchema({ type: 'string', format: 'uuid' }, spec)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('resolves $ref into components and builds an object shape', () => {
    const example = exampleFromSchema(
      { $ref: '#/components/schemas/LivenessBody' },
      spec,
    ) as Record<string, unknown>;
    expect(example.status).toBe('ok');
    expect(typeof example.version).toBe('string');
    expect('env' in example).toBe(true);
  });

  it('picks the non-null member of a union type', () => {
    expect(exampleFromSchema({ type: ['string', 'null'] }, spec)).toBe('string');
  });
});
