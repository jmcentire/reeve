// Recursive PII scrubber used by sentry.ts's beforeSend to clean
// every structured carrier Sentry transmits (event.extra,
// event.contexts, event.request.{data,headers,cookies}, exception
// stacktrace frames vars, breadcrumbs.data).
//
// Two non-obvious behaviors:
//
//   1. Cycle protection. Hono's request context, pg error objects with
//      .original self-refs, and Error.cause chains can all introduce
//      cycles. Without a seen-tracker, scrubObject would stack-overflow
//      inside Sentry's beforeSend — and Sentry suppresses thrown
//      exceptions during transmission, so the failure would be silent.
//      The WeakSet of seen objects breaks cycles by returning a
//      sentinel, which is correctness-preserving (the cyclic ref isn't
//      meaningful in transmitted form anyway).
//
//   2. Case-insensitive key matching. Header keys arrive with mixed
//      casing depending on the SDK (Hono lowercases inbound; Node's
//      ServerResponse preserves source casing). PII_FIELD_NAMES_SET is
//      pre-lowercased; we lookup `key.toLowerCase()` so `Authorization`
//      and `authorization` both redact.

import { PII_FIELD_NAMES_SET } from './pii-fields.js';

const REDACTED = '[REDACTED]';
const CYCLE = '[CYCLE]';

export function scrubObject(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value as object)) return CYCLE;
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((v) => scrubObject(v, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = PII_FIELD_NAMES_SET.has(k.toLowerCase()) ? REDACTED : scrubObject(v, seen);
  }
  return out;
}

// String-level redactor for free-text fields where key-name scrubbing
// can't reach. Used on Sentry's exception.values[].value (the rendered
// Error.message), which embeds Postgres-server text like
// `Key (email)=(jane@example.org) already exists` and synthetic
// PolicyViolationError messages.
//
// Patterns:
//   - email addresses (RFC-loose; matches anything with @ and a TLD)
//   - E.164 phone numbers (+ followed by 7-15 digits)
//
// Deliberately conservative: we'd rather miss a marginal pattern than
// mangle an error message that doesn't contain PII.
const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const E164_RE = /\+\d{7,15}\b/g;

export function redactPiiInString(input: string): string {
  return input.replace(EMAIL_RE, REDACTED).replace(E164_RE, REDACTED);
}
