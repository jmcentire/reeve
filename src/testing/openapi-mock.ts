// Spec-driven mock of Reeve's machine-consumable HTTP API.
//
// Reads docs/openapi/reeve.yaml and serves every documented path/method with a
// spec-shaped, schema-derived example body and the documented status code. This
// lets tests, the software-factory demo substrate (src/factory/demo/), and any
// cross-service dev harness point at a FAKE reeve — same routes, same shapes —
// without booting the real app, its Postgres, or any vendor.
//
// It is deliberately dependency-light: Hono (already the web stack) + js-yaml
// for the one-time spec parse. It imports NOTHING from src/ — the spec is the
// only source of truth, so the mock can never quietly diverge from a route
// module (the contract test in tests/integration/openapi-contract.test.ts is
// what keeps the SPEC honest against the real routes; this file keeps the MOCK
// honest against the spec).
//
// This is test/dev tooling — it is excluded from the production build
// (tsconfig.build.json) and only ever run via tsx (`npm run mock:reeve`).
//
// Usage:
//   Programmatic (tests / harness):
//     import { buildMockApp } from '@reeve/testing/openapi-mock';  // or relative
//     const app = buildMockApp();
//     const res = await app.request('/health/live');
//   Standalone server (dev / demo substrate):
//     npm run mock:reeve            # serves on REEVE_MOCK_PORT (default 4010)

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { load as parseYaml } from 'js-yaml';

// ─── Minimal OpenAPI shapes (only what the mock reads) ─────────────────────

export interface JsonSchema {
  readonly $ref?: string;
  readonly type?: string | readonly string[];
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly default?: unknown;
  readonly example?: unknown;
  readonly format?: string;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly items?: JsonSchema;
  readonly additionalProperties?: boolean | JsonSchema;
}

interface MediaType {
  readonly schema?: JsonSchema;
}

interface ResponseObject {
  readonly description?: string;
  readonly headers?: Readonly<
    Record<string, { readonly schema?: JsonSchema; readonly description?: string }>
  >;
  readonly content?: Readonly<Record<string, MediaType>>;
}

interface OperationObject {
  readonly operationId?: string;
  readonly responses?: Readonly<Record<string, ResponseObject>>;
}

type PathItem = Readonly<Record<string, OperationObject>>;

export interface OpenApiSpec {
  readonly openapi?: string;
  readonly info?: { readonly title?: string; readonly version?: string };
  readonly paths: Readonly<Record<string, PathItem>>;
  readonly components?: { readonly schemas?: Readonly<Record<string, JsonSchema>> };
}

// The HTTP methods an OpenAPI path item can carry that we mount.
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch', 'options', 'head'] as const;
type HttpMethod = (typeof HTTP_METHODS)[number];

const DEFAULT_SPEC_PATH = fileURLToPath(new URL('../../docs/openapi/reeve.yaml', import.meta.url));

// ─── Spec loading ──────────────────────────────────────────────────────────

export function loadReeveOpenApiSpec(specPath: string = DEFAULT_SPEC_PATH): OpenApiSpec {
  const raw = readFileSync(specPath, 'utf8');
  const doc = parseYaml(raw);
  if (!doc || typeof doc !== 'object' || !('paths' in doc)) {
    throw new Error(`openapi-mock: ${specPath} did not parse into an object with a paths map`);
  }
  return doc as OpenApiSpec;
}

// ─── Schema → example derivation ─────────────────────────────────────────────

// A fixed uuid so example bodies validate against format: uuid AND are stable
// across runs (a demo/test asserting on the mock stays deterministic).
const EXAMPLE_UUID = '00000000-0000-4000-8000-000000000000';
const EXAMPLE_DATE_TIME = '2026-01-01T00:00:00.000Z';

function resolveRef(ref: string, spec: OpenApiSpec): JsonSchema {
  // Only local component refs appear in reeve.yaml
  // (#/components/schemas/Name). Anything else is a spec authoring error.
  const prefix = '#/components/schemas/';
  if (!ref.startsWith(prefix)) {
    throw new Error(`openapi-mock: unsupported $ref '${ref}' (only ${prefix}* is resolvable)`);
  }
  const name = ref.slice(prefix.length);
  const schema = spec.components?.schemas?.[name];
  if (!schema) throw new Error(`openapi-mock: $ref '${ref}' does not resolve to a schema`);
  return schema;
}

// Pick the first non-null entry of a possibly-union type ([string,'null']).
function primaryType(type: string | readonly string[] | undefined): string | undefined {
  if (type === undefined) return undefined;
  if (typeof type === 'string') return type;
  return type.find((t) => t !== 'null') ?? type[0];
}

function stringExample(format: string | undefined): string {
  switch (format) {
    case 'uuid':
      return EXAMPLE_UUID;
    case 'date-time':
      return EXAMPLE_DATE_TIME;
    case 'email':
      return 'example@example.invalid';
    default:
      return 'string';
  }
}

// Build a spec-shaped example value from a JSON Schema, resolving $refs against
// the spec's component schemas. Prefers author-supplied signals (example →
// const → enum[0] → default) before falling back to type-driven defaults.
// `seen` guards against a pathological self-referential component schema.
export function exampleFromSchema(
  schema: JsonSchema,
  spec: OpenApiSpec,
  seen: readonly string[] = [],
): unknown {
  if (schema.$ref) {
    if (seen.includes(schema.$ref)) return null; // cycle guard
    return exampleFromSchema(resolveRef(schema.$ref, spec), spec, [...seen, schema.$ref]);
  }
  if (schema.example !== undefined) return schema.example;
  if (schema.const !== undefined) return schema.const;
  if (schema.enum !== undefined && schema.enum.length > 0) return schema.enum[0];
  if (schema.default !== undefined) return schema.default;

  const type = primaryType(schema.type);
  switch (type) {
    case 'object': {
      const out: Record<string, unknown> = {};
      const props = schema.properties ?? {};
      for (const [key, propSchema] of Object.entries(props)) {
        out[key] = exampleFromSchema(propSchema, spec, seen);
      }
      return out;
    }
    case 'array':
      return schema.items ? [exampleFromSchema(schema.items, spec, seen)] : [];
    case 'string':
      return stringExample(schema.format);
    case 'integer':
    case 'number':
      return 0;
    case 'boolean':
      return true;
    case 'null':
      return null;
    default:
      // Untyped / free-form object (additionalProperties: true, no type).
      return {};
  }
}

// ─── Response selection ──────────────────────────────────────────────────────

// Choose the canonical response to serve for an operation: the lowest 2xx if
// present, else the lowest 3xx (redirect flows like POST /book/:slug → 303),
// else the numerically-lowest documented status.
export function chooseResponseStatus(responses: Readonly<Record<string, ResponseObject>>): number {
  const codes = Object.keys(responses)
    .map((c) => Number.parseInt(c, 10))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  if (codes.length === 0) return 200;
  const twoxx = codes.find((c) => c >= 200 && c < 300);
  if (twoxx !== undefined) return twoxx;
  const threexx = codes.find((c) => c >= 300 && c < 400);
  if (threexx !== undefined) return threexx;
  return codes[0] as number;
}

// Convert an OpenAPI path template (/book/{slug}) to a Hono pattern
// (/book/:slug).
function toHonoPath(openApiPath: string): string {
  return openApiPath.replace(/\{([^}]+)\}/g, ':$1');
}

// ─── Handler construction ────────────────────────────────────────────────────

interface BuiltResponse {
  readonly status: number;
  readonly contentType: string | null;
  readonly body: unknown;
  readonly location: string | null;
}

// Resolve the (status, content-type, body) the mock returns for one operation.
// Exported so the mock's own test can assert it produces spec-shaped bodies.
export function buildResponseFor(operation: OperationObject, spec: OpenApiSpec): BuiltResponse {
  const responses = operation.responses ?? {};
  const status = chooseResponseStatus(responses);
  const response = responses[String(status)];
  const content = response?.content ?? {};

  // A redirect flow advertises a Location header — echo a placeholder derived
  // from the header's description so the shape (a 303 with Location) matches.
  let location: string | null = null;
  const locationHeader = response?.headers?.Location ?? response?.headers?.location;
  if (locationHeader) {
    location = locationHeader.description?.trim() || '/';
  }

  if (content['application/json']?.schema) {
    return {
      status,
      contentType: 'application/json',
      body: exampleFromSchema(content['application/json'].schema, spec),
      location,
    };
  }
  if (content['text/html']) {
    return {
      status,
      contentType: 'text/html',
      body: '<!doctype html><title>reeve mock</title>',
      location,
    };
  }
  if (content['text/plain']) {
    const schema = content['text/plain'].schema;
    const example = schema ? exampleFromSchema(schema, spec) : 'ok';
    return {
      status,
      contentType: 'text/plain',
      body: typeof example === 'string' ? example : 'ok',
      location,
    };
  }
  // No documented body (204 preflight, HEAD probes, bare redirects).
  return { status, contentType: null, body: null, location };
}

// Build the raw Response the mock returns for one operation. Returning a
// standard Response (rather than c.json/c.body) sidesteps Hono's literal
// ContentfulStatusCode typing — the spec carries arbitrary real HTTP codes
// (204/303/404/503/…), which a raw Response accepts as a plain number.
function toResponse(built: BuiltResponse): Response {
  const headers = new Headers({ 'X-Reeve-Mock': '1' });
  if (built.location) headers.set('Location', built.location);
  if (built.contentType === 'application/json') {
    headers.set('Content-Type', 'application/json');
    return new Response(JSON.stringify(built.body), { status: built.status, headers });
  }
  if (built.contentType === 'text/html') {
    headers.set('Content-Type', 'text/html; charset=utf-8');
    return new Response(String(built.body), { status: built.status, headers });
  }
  if (built.contentType === 'text/plain') {
    headers.set('Content-Type', 'text/plain; charset=utf-8');
    return new Response(String(built.body), { status: built.status, headers });
  }
  return new Response(null, { status: built.status, headers });
}

// ─── App assembly ────────────────────────────────────────────────────────────

export function buildMockApp(spec: OpenApiSpec = loadReeveOpenApiSpec()): Hono {
  const app = new Hono();

  for (const [openApiPath, pathItem] of Object.entries(spec.paths)) {
    const honoPath = toHonoPath(openApiPath);
    for (const method of HTTP_METHODS) {
      const operation = pathItem[method];
      if (!operation) continue;
      const built = buildResponseFor(operation, spec);
      registerRoute(app, method, honoPath, built);
    }
  }

  // Anything the spec doesn't document → 404, so a caller pointed at the mock
  // gets an honest "reeve doesn't serve that" instead of a hang.
  app.all('*', () =>
    toResponse({
      status: 404,
      contentType: 'application/json',
      body: { error: 'not found (openapi mock)' },
      location: null,
    }),
  );

  return app;
}

function registerRoute(app: Hono, method: HttpMethod, path: string, built: BuiltResponse): void {
  const handler = (): Response => toResponse(built);
  switch (method) {
    case 'get':
      app.get(path, handler);
      return;
    case 'put':
      app.put(path, handler);
      return;
    case 'post':
      app.post(path, handler);
      return;
    case 'delete':
      app.delete(path, handler);
      return;
    case 'patch':
      app.patch(path, handler);
      return;
    case 'options':
      app.options(path, handler);
      return;
    case 'head':
      app.on('HEAD', path, handler);
      return;
  }
}

// ─── Standalone runner (npm run mock:reeve) ──────────────────────────────────

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return (
    import.meta.url === `file://${entry}` || import.meta.url === new URL(`file://${entry}`).href
  );
}

async function main(): Promise<void> {
  const { serve } = await import('@hono/node-server');
  const spec = loadReeveOpenApiSpec();
  const app = buildMockApp(spec);
  const port = Number.parseInt(process.env.REEVE_MOCK_PORT ?? '4010', 10);
  serve({ fetch: app.fetch, port }, (info) => {
    const count = Object.values(spec.paths).reduce(
      (n, item) => n + HTTP_METHODS.filter((m) => item[m]).length,
      0,
    );
    // Intentional stdout for a CLI runner (not application code); this file is
    // excluded from the production build and only runs under tsx.
    process.stdout.write(
      `reeve openapi mock (spec v${spec.info?.version ?? '?'}) listening on :${info.port} — ${count} operations\n`,
    );
  });
}

if (isMainModule()) {
  main().catch((err: unknown) => {
    process.stderr.write(`reeve openapi mock failed to start: ${String(err)}\n`);
    process.exitCode = 1;
  });
}
