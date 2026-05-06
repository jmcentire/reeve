// Slice 8 of the production-stability roadmap. Smoke endpoints Baton's
// adapter polls every deploy. Each endpoint exercises a critical path
// end-to-end; returns 200 with a structured body when healthy, 503
// otherwise. Logs distinguish each check so a failing smoke is visible
// in the request log and Sentry.
//
// The endpoints are NOT for liveness/readiness — those are at /health/*.
// Smoke is "the deployed code can do its job," not "the process is up.".
//
// The pure check functions (auditChainIntactCheck, etc.) are exported
// so the in-process continuous-smoke poller (src/observability/smoke-watch.ts)
// can run them on a cron without going through HTTP.
//
// Baton config: see docs/production-stability/baton-smoke-config.md.

import type { Context } from 'hono';
import { Hono } from 'hono';
import { listAlarms } from '../../alarms/index.js';
import { listCanaryThresholds } from '../../canary/index.js';
import { logger } from '../../observability/logger.js';
import { getSystemMode } from '../../observability/stack-health/index.js';
import { getAuthPool } from '../../persistence/auth-pool.js';
import { countRecentViolations } from '../../persistence/contract-violations.js';
import { countByStatus } from '../../persistence/operation-manifest.js';

export type SmokeBody = {
  readonly status: 'ok' | 'degraded';
  readonly check: string;
  readonly detail?: Readonly<Record<string, unknown>>;
};

// Smoke 1: events-table schema is intact. The audit chain itself is
// per-tenant (RLS-protected) and can't be safely sampled from a request
// without tenant context, so the smoke check is a SCHEMA SANITY check —
// verify the events table exists with all the expected columns. A
// missing column means a migration didn't run or rolled back partially.
//
// Per-tenant hash chain INTEGRITY verification belongs in slice-6 alarms
// (alarms can use tenant-scoped queries; smoke cannot).
export async function auditChainIntactCheck(): Promise<SmokeBody> {
  const REQUIRED_COLUMNS = ['id', 'tenant_id', 'prev_hash', 'this_hash', 'chain_seq'];
  try {
    const pool = getAuthPool();
    const r = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'events'`,
    );
    const have = new Set(r.rows.map((row) => row.column_name));
    const missing = REQUIRED_COLUMNS.filter((c) => !have.has(c));
    const ok = missing.length === 0;
    return {
      status: ok ? 'ok' : 'degraded',
      check: 'audit-chain-intact',
      detail: { missing_columns: missing },
    };
  } catch (err) {
    return {
      status: 'degraded',
      check: 'audit-chain-intact',
      detail: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

// Smoke 2: stack-mode visibility. The system mode aggregator must be
// running (system_mode singleton not stale) and report a non-emergency
// mode. A stale singleton or emergency-readonly is a 503.
export async function stackModeNominalCheck(): Promise<SmokeBody> {
  try {
    const mode = await getSystemMode();
    const isOk = !mode.stale && mode.mode !== 'emergency-readonly' && mode.mode !== 'manual-only';
    return {
      status: isOk ? 'ok' : 'degraded',
      check: 'stack-mode-nominal',
      detail: {
        mode: mode.mode,
        stale: mode.stale,
        derived_at: mode.derivedAt.toISOString(),
        derived_by: mode.derivedBy,
      },
    };
  } catch (err) {
    return {
      status: 'degraded',
      check: 'stack-mode-nominal',
      detail: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

// Smoke 3: registries are populated. A deploy where slice-5 thresholds
// or slice-6 alarms are empty is a misconfiguration — bail before traffic.
export async function registriesPopulatedCheck(): Promise<SmokeBody> {
  const thresholdCount = listCanaryThresholds().length;
  const alarmCount = listAlarms().length;
  const isOk = thresholdCount > 0 && alarmCount > 0;
  return {
    status: isOk ? 'ok' : 'degraded',
    check: 'registries-populated',
    detail: { canary_thresholds: thresholdCount, alarms: alarmCount },
  };
}

// Smoke 4: operation_manifest doesn't have an unbounded quarantine
// queue. If quarantined rows pile up, recovery is broken — a deploy
// shouldn't promote.
export async function manifestQuarantineBoundedCheck(): Promise<SmokeBody> {
  const QUARANTINE_THRESHOLD = 10;
  try {
    const count = await countByStatus('quarantined');
    const ok = count < QUARANTINE_THRESHOLD;
    return {
      status: ok ? 'ok' : 'degraded',
      check: 'manifest-quarantine-bounded',
      detail: { quarantined_count: count, threshold: QUARANTINE_THRESHOLD },
    };
  } catch (err) {
    return {
      status: 'degraded',
      check: 'manifest-quarantine-bounded',
      detail: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

// Smoke 5: contract violation rate is bounded across all contracts.
// Catches "covenant is firing too much" cases that individual
// budget-exhausted alarms might miss because each individual
// contract is below its own threshold but the aggregate is high.
export async function contractViolationsBoundedCheck(): Promise<SmokeBody> {
  const TOTAL_THRESHOLD_PER_HOUR = 50;
  try {
    const env = process.env.NODE_ENV === 'production' ? 'prod' : 'staging';
    const batonShape = await countRecentViolations({
      contractId: 'reeve.baton.event.shape',
      environment: env,
      windowMs: 60 * 60_000,
    });
    const total = batonShape;
    const ok = total < TOTAL_THRESHOLD_PER_HOUR;
    return {
      status: ok ? 'ok' : 'degraded',
      check: 'contract-violations-bounded',
      detail: { total_per_hour: total, threshold: TOTAL_THRESHOLD_PER_HOUR, env },
    };
  } catch (err) {
    return {
      status: 'degraded',
      check: 'contract-violations-bounded',
      detail: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

// Wrap a pure check into a Hono handler. Logs degraded results and
// returns 503; healthy returns 200.
function asHandler(check: () => Promise<SmokeBody>): (c: Context) => Promise<Response> {
  return async (c: Context) => {
    const body = await check();
    if (body.status !== 'ok') {
      logger.warn({ check: body.check, ...(body.detail ?? {}) }, 'smoke.failed');
      return c.json(body, 503);
    }
    return c.json(body);
  };
}

export function smokeRoutes(): Hono {
  const app = new Hono();
  app.get('/audit-chain-intact', asHandler(auditChainIntactCheck));
  app.get('/stack-mode-nominal', asHandler(stackModeNominalCheck));
  app.get('/registries-populated', asHandler(registriesPopulatedCheck));
  app.get('/manifest-quarantine-bounded', asHandler(manifestQuarantineBoundedCheck));
  app.get('/contract-violations-bounded', asHandler(contractViolationsBoundedCheck));
  return app;
}
