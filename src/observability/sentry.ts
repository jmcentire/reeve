// Sentry wiring. Active only when SENTRY_REEVE_DSN is set, so dev and
// test environments stay quiet. The SDK's error capture is the value
// here; performance monitoring is off (sampleRate 0) until we know
// what to trace and what to ignore — sampling everything would burn
// the free tier in a day.
//
// Privacy posture: Sentry can attach arbitrary structured data to an
// event from many directions:
//   - event.extra and event.contexts (caller-supplied)
//   - event.request.data (HTTP body)
//   - event.request.headers (Authorization, Cookie!)
//   - event.request.cookies
//   - event.exception.values[].stacktrace.frames[].vars (locals)
//   - event.breadcrumbs[].data
//
// `beforeSend` walks every one of those carriers through scrubObject
// (pii-scrub.ts), which redacts any field whose key matches the
// shared PII_FIELD_NAMES_SET (pii-fields.ts) — same source of truth
// as logger.ts's pino redact paths. `sendDefaultPii: false` is also
// set defensively, but we don't trust it alone since vendor SDKs and
// future Sentry integrations may attach PII through paths the
// `defaultPii` flag doesn't cover.
//
// We deliberately do NOT enable `includeLocalVariables`. Local
// variable names in the codebase (`body`, `text`, `t`) are too easy
// to forget when expanding the scrub list; keeping locals off the
// wire entirely is safer than per-name redaction.

import * as Sentry from '@sentry/node';
import type { Env } from '../config/env.js';
import { logger } from './logger.js';
import { scrubObject } from './pii-scrub.js';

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
    includeLocalVariables: false,
    beforeSend: scrubEvent,
    beforeBreadcrumb: scrubBreadcrumb,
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

// Walk every Sentry-defined structured carrier through the scrubber.
// Direct mutation of the event object is the SDK contract for
// beforeSend (see @sentry/types ErrorEvent).
function scrubEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  if (event.extra) event.extra = scrubObject(event.extra) as typeof event.extra;
  if (event.contexts) event.contexts = scrubObject(event.contexts) as typeof event.contexts;
  if (event.tags) event.tags = scrubObject(event.tags) as typeof event.tags;
  if (event.user) event.user = scrubObject(event.user) as typeof event.user;

  if (event.request) {
    if (event.request.data) {
      event.request.data = scrubObject(event.request.data);
    }
    if (event.request.headers) {
      event.request.headers = scrubObject(event.request.headers) as typeof event.request.headers;
    }
    if (event.request.cookies) {
      event.request.cookies = scrubObject(event.request.cookies) as typeof event.request.cookies;
    }
    if (event.request.query_string) {
      event.request.query_string = scrubObject(
        event.request.query_string,
      ) as typeof event.request.query_string;
    }
  }

  // Stack frames from synthesized exceptions can include `vars` (a map
  // of local variables and their values). includeLocalVariables is off
  // above, but defense-in-depth: scrub anyway in case an integration
  // (e.g., contextLines) attaches vars through a path we missed.
  if (event.exception?.values) {
    for (const ex of event.exception.values) {
      if (ex.stacktrace?.frames) {
        for (const frame of ex.stacktrace.frames) {
          if (frame.vars) frame.vars = scrubObject(frame.vars) as typeof frame.vars;
        }
      }
    }
  }

  if (event.breadcrumbs) {
    for (const b of event.breadcrumbs) {
      if (b.data) b.data = scrubObject(b.data) as typeof b.data;
    }
  }

  return event;
}

// Breadcrumbs are best-effort context. Drop the data field entirely
// when present — breadcrumb categories like 'http' attach raw URLs
// (which can include customer-id query strings), and 'console'
// breadcrumbs include the logged message verbatim.
function scrubBreadcrumb(breadcrumb: Sentry.Breadcrumb): Sentry.Breadcrumb | null {
  if (breadcrumb.data) {
    breadcrumb.data = scrubObject(breadcrumb.data) as typeof breadcrumb.data;
  }
  return breadcrumb;
}
