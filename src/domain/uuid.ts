// UUID-shape validation. Use at trust boundaries (URL params, webhook
// path segments, anywhere a string lands and we want to refuse before
// it flows into a parameterized query). Postgres parses ill-formed
// UUIDs with `invalid input syntax for type uuid` — that's a 500 the
// operator doesn't need to see when a 404 is honest.

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}
