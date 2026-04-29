// Canonical list of field names that may carry PII or secrets.
// Consumed by:
//   - logger.ts (pino redact paths, glob-prefixed)
//   - pii-scrub.ts (recursive object scrubber for Sentry events)
//
// When adding a field name here, both consumers pick it up automatically.
//
// Categories:
//   - Secrets (passwords, tokens, API keys, session cookies) — should
//     never appear in logs/events even by accident
//   - Customer PII (email, phone, address, name) — present in business
//     tables and webhook payloads; logging them is a privacy regression
//   - Message content (body, subject, transcript) — customer-authored
//     and protected by GDPR/CCPA; any leak is a notifiable event
//   - External identifiers that join to PII (recordingUrl, recordingId,
//     transcriptionId) — not PII alone but pivotable

export const PII_FIELD_NAMES: readonly string[] = [
  // Secrets
  'password',
  'token',
  'api_key',
  'apiKey',
  'secret',
  'authorization',
  'cookie',

  // Customer PII
  'email',
  'phone',
  'phoneE164',
  'fromNumber',
  'toNumber',
  'phoneNumber',
  'displayName',
  'address',
  'addressLine1',
  'addressLine2',

  // Message content (the load-bearing privacy field — customer-authored)
  'body',
  'bodyText',
  'text',
  'subject',
  'notes',
  'transcript',

  // External identifiers that pivot to PII
  'recordingUrl',
  'recordingId',
  'transcriptionId',

  // Recipient address fields. `to` is the canonical Resend/Gmail field
  // name; logging it leaks the customer's email even when `email` is
  // redacted elsewhere in the same payload.
  'to',
] as const;

// Set form for fast O(1) lookup in scrub paths. Lowercase-normalised
// keys go in; consumers should compare via `.has(key.toLowerCase())`
// to defend against header casing variants (e.g. `Authorization` vs
// `authorization` from third-party SDKs).
export const PII_FIELD_NAMES_SET: ReadonlySet<string> = new Set(
  PII_FIELD_NAMES.map((k) => k.toLowerCase()),
);

// Pino redact paths. fast-redact's `*` is a SINGLE-segment wildcard,
// so `*.email` matches `<topKey>.email` (depth 2 from log root) and
// nothing else. Top-level fields (`{email}`) and depth-3+ paths
// (`req.body.email`, `webhook.event.data.phone`) need explicit entries.
// We enumerate the depth tiers up to 4 levels — beyond that, structured
// logging is rare in practice; if you find yourself logging deeper,
// flatten the payload before logging or extend the tiers here.
//
// Plus the explicit request-header paths that pino's wildcard doesn't
// reach (request headers are nested under req.headers; this catches
// any third-party middleware that attaches headers as req.headers.X).
export const PINO_REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  // Bare top-level: `{email: 'x'}`
  ...PII_FIELD_NAMES,
  // Depth 2: `{user: {email: 'x'}}`
  ...PII_FIELD_NAMES.map((name) => `*.${name}`),
  // Depth 3: `{req: {body: {email: 'x'}}}`
  ...PII_FIELD_NAMES.map((name) => `*.*.${name}`),
  // Depth 4: `{outer: {req: {body: {email}}}}`
  ...PII_FIELD_NAMES.map((name) => `*.*.*.${name}`),
];
