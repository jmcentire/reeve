// Continuous smoke poller. Runs the same /smoke/* checks Baton would
// poll if it were deployed, on a fixed interval inside Reeve. Defensive
// — protects against silent regressions when no external uptime monitor
// is wired.
//
// On a degraded result, emits a structured warn log so Sentry groups
// by check name. Sentry's `smoke-watch.<id>_degraded` alerts fire from
// there; no separate alarm registration needed (the log carries the
// signal).
//
// In-process, not over HTTP. The pure check functions in
// src/web/smoke/routes.ts are imported directly so we don't need to
// know our own listening port.

import {
  type SmokeBody,
  auditChainIntactCheck,
  authRoleGrantCatalogCheck,
  contractViolationsBoundedCheck,
  manifestQuarantineBoundedCheck,
  registriesPopulatedCheck,
  stackModeNominalCheck,
} from '../web/smoke/routes.js';
import { logger } from './logger.js';

const SMOKE_CHECKS: ReadonlyArray<{
  readonly id: string;
  readonly fn: () => Promise<SmokeBody>;
}> = [
  { id: 'audit-chain-intact', fn: auditChainIntactCheck },
  { id: 'stack-mode-nominal', fn: stackModeNominalCheck },
  { id: 'registries-populated', fn: registriesPopulatedCheck },
  { id: 'manifest-quarantine-bounded', fn: manifestQuarantineBoundedCheck },
  { id: 'contract-violations-bounded', fn: contractViolationsBoundedCheck },
  { id: 'auth-role-grants', fn: authRoleGrantCatalogCheck },
];

export type SmokeResult = {
  readonly id: string;
  readonly status: 'ok' | 'degraded';
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly elapsedMs: number;
};

export async function runOneSmokeCheck(check: (typeof SMOKE_CHECKS)[number]): Promise<SmokeResult> {
  const t0 = performance.now();
  try {
    const body = await check.fn();
    return {
      id: check.id,
      status: body.status,
      ...(body.detail ? { detail: body.detail } : {}),
      elapsedMs: performance.now() - t0,
    };
  } catch (err) {
    return {
      id: check.id,
      status: 'degraded',
      detail: { error: err instanceof Error ? err.message : String(err) },
      elapsedMs: performance.now() - t0,
    };
  }
}

export async function runContinuousSmoke(): Promise<readonly SmokeResult[]> {
  const results = await Promise.all(SMOKE_CHECKS.map((c) => runOneSmokeCheck(c)));

  for (const r of results) {
    if (r.status === 'ok') {
      logger.info({ check: r.id, elapsedMs: Math.round(r.elapsedMs) }, `smoke-watch.${r.id}_ok`);
    } else {
      logger.warn(
        {
          check: r.id,
          elapsedMs: Math.round(r.elapsedMs),
          ...(r.detail ?? {}),
        },
        `smoke-watch.${r.id}_degraded`,
      );
    }
  }

  return results;
}
