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
import { redactPiiInString, scrubObject } from './pii-scrub.js';
import { getCurrentPactKey, pactKeyOf } from './sentinel.js';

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
    beforeSend: (event, hint) => scrubEvent(event, hint),
    beforeBreadcrumb: scrubBreadcrumb,
  });
  initialized = true;
  logger.info({ env: env.NODE_ENV }, 'sentry initialized');
}

// Capture an exception explicitly. Safe to call when Sentry isn't
// initialized — it's a no-op in that case.
//
// Sentinel attribution: the active PACT key (or one previously
// stamped on the error via enrichErrorWithPact) is added as a tag.
// Sentry groups events by tag, so failures attribute to the
// contract that was running, independent of which file the throw
// happens in.
export function captureException(err: unknown, context?: Record<string, unknown>): void {
  if (!initialized) return;
  const pactKey = pactKeyOf(err) ?? getCurrentPactKey();
  const tags: Record<string, string> = pactKey ? { pact_key: pactKey } : {};
  if (!context) {
    Sentry.captureException(err, { tags });
    return;
  }
  const scrubbed = scrubObject(context) as Record<string, unknown>;
  Sentry.captureException(err, { extra: scrubbed, tags });
}

// Walk every Sentry-defined structured carrier through the scrubber.
// Direct mutation of the event object is the SDK contract for
// beforeSend (see @sentry/types ErrorEvent).
function scrubEvent(event: Sentry.ErrorEvent, hint?: Sentry.EventHint): Sentry.ErrorEvent {
  // Sentinel attribution: pull the PACT key off the original Error
  // (stamped by enrichErrorWithPact) or fall back to the active
  // AsyncLocalStorage scope. `hint.originalException` is the raw
  // Error object before Sentry serialized it; the Symbol-keyed
  // property survives that path. Done before tag-scrub so the
  // value goes through the same redactor as operator-supplied tags.
  const pactKey = pactKeyOf(hint?.originalException) ?? getCurrentPactKey();
  if (pactKey) {
    event.tags = { ...(event.tags ?? {}), pact_key: pactKey };
  }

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

  // Exception payloads. The rendered Error.message ships in
  // exception.values[].value verbatim — and it often embeds PII:
  // Postgres unique-constraint errors include `Key (email)=(...)`,
  // PolicyViolationError encodes payload values, etc. Run a
  // string-level redactor over .value; key-name scrubbing can't
  // reach inside a free-text string.
  //
  // Stack frame vars are also scrubbed defensively — includeLocal-
  // Variables is off, but an integration (e.g., contextLines) may
  // attach vars through a path we missed.
  if (event.exception?.values) {
    for (const ex of event.exception.values) {
      if (typeof ex.value === 'string') {
        ex.value = redactPiiInString(ex.value);
      }
      if (ex.stacktrace?.frames) {
        for (const frame of ex.stacktrace.frames) {
          if (frame.vars) frame.vars = scrubObject(frame.vars) as typeof frame.vars;
        }
      }
    }
  }

  // Breadcrumbs are dropped at the beforeBreadcrumb hook; the array
  // here would be empty. Belt-and-braces: if anything snuck through,
  // strip data and message.
  // Sentry.Breadcrumb declares data/message as exact-optional, so
  // strict TS rejects `b.data = undefined`. Cast to a loose record
  // to clear the fields without delete (Biome dislikes delete) and
  // without violating the original strict types externally.
  if (event.breadcrumbs) {
    for (const b of event.breadcrumbs) {
      const loose = b as Record<string, unknown>;
      loose.data = undefined;
      loose.message = undefined;
    }
  }

  return event;
}

// Breadcrumbs are best-effort context with too many leaky carriers
// (httpIntegration ships raw URLs in `data.url` — including R2
// presigned URLs and OAuth callback URLs with codes/state;
// consoleIntegration puts logged messages verbatim in `message`;
// XHR fetch breadcrumbs include request bodies). The redaction
// surface is unbounded, so we drop the leaky fields entirely. The
// breadcrumb's category and timestamp still tell us what kind of
// thing happened, just not its contents.
function scrubBreadcrumb(breadcrumb: Sentry.Breadcrumb): Sentry.Breadcrumb | null {
  // Cast to a loose record to clear data/message without delete
  // (Biome's noDelete) or assigning undefined to exact-optional fields
  // (TS exactOptionalPropertyTypes).
  const loose = breadcrumb as Record<string, unknown>;
  loose.data = undefined;
  loose.message = undefined;
  return breadcrumb;
}
