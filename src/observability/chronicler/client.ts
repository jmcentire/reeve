// Chronicler HTTP client. Chronicler is the cross-component event
// collection + story assembly service (~/Code/chronicler). Reeve emits
// correlated events here so Chronicler can group them into stories at
// configurable granularities (request, service, journey).
//
// Webhook source: POST <CHRONICLER_HTTP_URL>/events with JSON body.
// Body shape is open — Chronicler's correlation engine reads
// configurable keys (trace_id, entity_id, session_id) to group events
// into stories.
//
// When CHRONICLER_HTTP_URL is unset, emit() is a no-op that logs once
// at boot. The integration lights up when the URL is configured.

import { withResourceBudget } from '@stack/aegis';
import { loadEnv } from '../../config/env.js';
import { logger } from '../logger.js';

export type ChroniclerEvent = {
  readonly source: string;
  readonly kind: string; // dotted lowercase, e.g. 'reeve.action.shipped'
  readonly timestamp: string; // ISO 8601
  readonly trace_id?: string;
  readonly entity_id?: string;
  readonly session_id?: string;
  readonly tenant_id?: string;
  readonly component_id?: string;
  readonly payload: Readonly<Record<string, unknown>>;
};

export type EmitResult =
  | { readonly status: 'ok' }
  | { readonly status: 'unreachable'; readonly reason: string };

let warnedUnconfigured = false;

function warnOnceUnconfigured(): void {
  if (warnedUnconfigured) return;
  warnedUnconfigured = true;
  logger.info(
    { component: 'chronicler' },
    'chronicler.unconfigured: CHRONICLER_HTTP_URL unset; emit() is a no-op',
  );
}

export async function emitChroniclerEvent(event: ChroniclerEvent): Promise<EmitResult> {
  const env = loadEnv();
  if (!env.CHRONICLER_HTTP_URL) {
    warnOnceUnconfigured();
    return { status: 'unreachable', reason: 'CHRONICLER_HTTP_URL not configured' };
  }

  const url = new URL('/events', env.CHRONICLER_HTTP_URL);

  try {
    return await withResourceBudget(
      {
        budget: { timeoutMs: 2_000, signalRespecting: true },
        tags: {
          component: 'reeve.observability.chronicler',
          op: 'http.emit_event',
          ...(event.tenant_id !== undefined ? { tenantId: event.tenant_id } : {}),
        },
        primaryResourceClass: 'io',
      },
      async (signal) => {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (env.CHRONICLER_API_KEY) {
          headers.authorization = `Bearer ${env.CHRONICLER_API_KEY}`;
        }
        const res = await fetch(url, {
          method: 'POST',
          signal,
          headers,
          body: JSON.stringify(event),
        });
        if (!res.ok) {
          return {
            status: 'unreachable' as const,
            reason: `chronicler HTTP ${res.status}`,
          };
        }
        return { status: 'ok' as const };
      },
    );
  } catch (err) {
    // Chronicler is best-effort observability. Emit failure must NOT
    // poison the request path — log + return unreachable, never throw.
    return {
      status: 'unreachable',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
