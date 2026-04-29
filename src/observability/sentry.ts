// Sentry wiring. Active only when SENTRY_DSN is set, so dev and test
// environments stay quiet. The SDK's error capture is the value here;
// performance monitoring is off (sampleRate 0) until we know what to
// trace and what to ignore — sampling everything would burn the free
// tier in a day.
//
// Privacy note: Sentry can capture request headers, query strings,
// JSON payloads, and the local frames around an exception. Any of
// those can carry PII that the application carefully avoids logging.
// `beforeSend` strips a known set of PII fields out of `event.extra`,
// `event.contexts`, and `event.request.data` before transmission. The
// list mirrors logger.ts's redact paths for parity.

import * as Sentry from '@sentry/node';
import type { Env } from '../config/env.js';
import { logger } from './logger.js';

const PII_KEYS = new Set([
  'password',
  'token',
  'api_key',
  'apiKey',
  'secret',
  'authorization',
  'cookie',
  'email',
  'phone',
  'phoneE164',
  'fromNumber',
  'toNumber',
  'phoneNumber',
  'recordingUrl',
  'transcript',
]);

const REDACTED = '[REDACTED]';

let initialized = false;

export function initSentry(env: Env): void {
  if (initialized) return;
  if (!env.SENTRY_REEVE_DSN) return; // Sentry is opt-in; absent DSN means no-op.

  Sentry.init({
    dsn: env.SENTRY_REEVE_DSN,
    environment: env.NODE_ENV,
    release: process.env.npm_package_version,
    tracesSampleRate: 0,
    sendDefaultPii: false,
    beforeSend: scrubEvent,
  });
  initialized = true;
  logger.info({ env: env.NODE_ENV }, 'sentry initialized');
}

// Capture an exception explicitly. Safe to call when Sentry isn't
// initialized — it's a no-op in that case.
export function captureException(err: unknown, context?: Record<string, unknown>): void {
  if (!initialized) return;
  if (!context) {
    Sentry.captureException(err);
    return;
  }
  const scrubbed = scrubObject(context) as Record<string, unknown>;
  Sentry.captureException(err, { extra: scrubbed });
}

// Recursively scrub PII keys out of any object/array we'd transmit.
// Used by beforeSend to clean event.extra, event.contexts.*, and
// event.request.data — Sentry's three structured carriers for arbitrary
// app data.
function scrubEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  if (event.extra) event.extra = scrubObject(event.extra) as typeof event.extra;
  if (event.contexts) event.contexts = scrubObject(event.contexts) as typeof event.contexts;
  if (event.request?.data) {
    event.request.data = scrubObject(event.request.data);
  }
  return event;
}

function scrubObject(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(scrubObject);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = PII_KEYS.has(k) ? REDACTED : scrubObject(v);
  }
  return out;
}

// Exposed for unit tests only. Not part of the public API.
export const __test_scrubObject = scrubObject;
