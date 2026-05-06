// Vigil HTTP client. Vigil is the off-path anomaly detection service
// (~/Code/vigil). Reeve emits trace_samples to the shared DB; vigil
// reads them, builds rolling p95 baselines, and surfaces anomalies
// when the observed value exceeds 3x the baseline.
//
// This client wraps vigil's /v1/anomalies + /v1/anomalies/{id}/dismiss
// endpoints. When VIGIL_HTTP_URL is unset, the client returns the
// "unreachable" state without making a request — operator dashboard
// renders a "vigil not configured" hint instead of failing.

import { withResourceBudget } from '@stack/aegis';
import { loadEnv } from '../../config/env.js';
import { logger } from '../logger.js';

export type VigilAnomaly = {
  readonly id: string;
  readonly pattern_id: string;
  readonly component: string;
  readonly op: string;
  readonly tenant_id: string | null;
  readonly baseline_window: string;
  readonly baseline_value: number;
  readonly observed_window: string;
  readonly observed_value: number;
  readonly multiplier: number;
  readonly sample_event_ids: readonly string[];
  readonly detected_at: string;
  readonly dismissed_at: string | null;
  readonly dismiss_reason: string | null;
};

export type VigilQueryResult =
  | { readonly status: 'ok'; readonly anomalies: readonly VigilAnomaly[] }
  | { readonly status: 'unreachable'; readonly reason: string };

export type VigilDismissResult =
  | { readonly status: 'ok' }
  | { readonly status: 'unreachable'; readonly reason: string };

export type VigilQueryArgs = {
  readonly tenantId?: string;
  readonly component?: string;
  readonly op?: string;
  readonly since?: string; // e.g. '24h', '7d'
  readonly includeDismissed?: boolean;
  readonly limit?: number;
  readonly offset?: number;
};

let warnedUnconfigured = false;

function warnOnceUnconfigured(): void {
  if (warnedUnconfigured) return;
  warnedUnconfigured = true;
  logger.info(
    { component: 'vigil' },
    'vigil.unconfigured: VIGIL_HTTP_URL unset; anomaly UI will show unreachable',
  );
}

export async function listVigilAnomalies(args: VigilQueryArgs = {}): Promise<VigilQueryResult> {
  const env = loadEnv();
  if (!env.VIGIL_HTTP_URL) {
    warnOnceUnconfigured();
    return { status: 'unreachable', reason: 'VIGIL_HTTP_URL not configured' };
  }

  const url = new URL('/v1/anomalies', env.VIGIL_HTTP_URL);
  if (args.tenantId) url.searchParams.set('tenant_id', args.tenantId);
  if (args.component) url.searchParams.set('component', args.component);
  if (args.op) url.searchParams.set('op', args.op);
  if (args.since) url.searchParams.set('since', args.since);
  if (args.includeDismissed) url.searchParams.set('include_dismissed', 'true');
  if (args.limit !== undefined) url.searchParams.set('limit', String(args.limit));
  if (args.offset !== undefined) url.searchParams.set('offset', String(args.offset));

  try {
    return await withResourceBudget(
      {
        budget: { timeoutMs: 3_000, signalRespecting: true },
        tags: {
          component: 'reeve.observability.vigil',
          op: 'http.get_anomalies',
          ...(args.tenantId !== undefined ? { tenantId: args.tenantId } : {}),
        },
        primaryResourceClass: 'io',
      },
      async (signal) => {
        const res = await fetch(url, { signal, headers: { accept: 'application/json' } });
        if (!res.ok) {
          return {
            status: 'unreachable' as const,
            reason: `vigil HTTP ${res.status}`,
          };
        }
        const body = (await res.json()) as { anomalies?: readonly VigilAnomaly[] };
        return {
          status: 'ok' as const,
          anomalies: body.anomalies ?? [],
        };
      },
    );
  } catch (err) {
    return {
      status: 'unreachable',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function dismissVigilAnomaly(args: {
  id: string;
  reason: string;
}): Promise<VigilDismissResult> {
  const env = loadEnv();
  if (!env.VIGIL_HTTP_URL) {
    warnOnceUnconfigured();
    return { status: 'unreachable', reason: 'VIGIL_HTTP_URL not configured' };
  }

  const url = new URL(`/v1/anomalies/${encodeURIComponent(args.id)}/dismiss`, env.VIGIL_HTTP_URL);

  try {
    return await withResourceBudget(
      {
        budget: { timeoutMs: 3_000, signalRespecting: true },
        tags: {
          component: 'reeve.observability.vigil',
          op: 'http.dismiss_anomaly',
        },
        primaryResourceClass: 'io',
      },
      async (signal) => {
        const res = await fetch(url, {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reason: args.reason }),
        });
        if (!res.ok) {
          return {
            status: 'unreachable' as const,
            reason: `vigil HTTP ${res.status}`,
          };
        }
        return { status: 'ok' as const };
      },
    );
  } catch (err) {
    return {
      status: 'unreachable',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
