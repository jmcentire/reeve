// Slice 8 of the production-stability roadmap. Smoke endpoints Baton's
// adapter polls every deploy. Each endpoint exercises a critical path
// end-to-end; returns 200 with a structured body when healthy, 503
// otherwise. Logs distinguish each check so a failing smoke is visible
// in the request log and Sentry.
//
// The endpoints are NOT for liveness/readiness — those are at /health/*.
// Smoke is "the deployed code can do its job," not "the process is up."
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

type SmokeBody = {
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
async function auditChainIntact(c: Context): Promise<Response> {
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
    const body: SmokeBody = {
      status: ok ? 'ok' : 'degraded',
      check: 'audit-chain-intact',
      detail: { missing_columns: missing },
    };
    if (!ok) {
      logger.error({ check: 'audit-chain-intact', missing }, 'smoke.failed');
      return c.json(body, 503);
    }
    return c.json(body);
  } catch (err) {
    const detail = { error: err instanceof Error ? err.message : String(err) };
    logger.error({ check: 'audit-chain-intact', ...detail }, 'smoke.error');
    return c.json({ status: 'degraded', check: 'audit-chain-intact', detail }, 503);
  }
}

// Smoke 2: stack-mode visibility. The system mode aggregator must be
// running (system_mode singleton not stale) and report a non-emergency
// mode. A stale singleton or emergency-readonly is a 503.
async function stackModeNominal(c: Context): Promise<Response> {
  try {
    const mode = await getSystemMode();
    const isOk = !mode.stale && mode.mode !== 'emergency-readonly' && mode.mode !== 'manual-only';
    const body: SmokeBody = {
      status: isOk ? 'ok' : 'degraded',
      check: 'stack-mode-nominal',
      detail: {
        mode: mode.mode,
        stale: mode.stale,
        derived_at: mode.derivedAt.toISOString(),
        derived_by: mode.derivedBy,
      },
    };
    if (!isOk) {
      logger.warn({ check: 'stack-mode-nominal', ...body.detail }, 'smoke.failed');
      return c.json(body, 503);
    }
    return c.json(body);
  } catch (err) {
    const detail = { error: err instanceof Error ? err.message : String(err) };
    logger.error({ check: 'stack-mode-nominal', ...detail }, 'smoke.error');
    return c.json({ status: 'degraded', check: 'stack-mode-nominal', detail }, 503);
  }
}

// Smoke 3: registries are populated. A deploy where slice-5 thresholds
// or slice-6 alarms are empty is a misconfiguration — bail before traffic.
async function registriesPopulated(c: Context): Promise<Response> {
  const thresholdCount = listCanaryThresholds().length;
  const alarmCount = listAlarms().length;
  const isOk = thresholdCount > 0 && alarmCount > 0;
  const body: SmokeBody = {
    status: isOk ? 'ok' : 'degraded',
    check: 'registries-populated',
    detail: { canary_thresholds: thresholdCount, alarms: alarmCount },
  };
  if (!isOk) {
    logger.error({ check: 'registries-populated', ...body.detail }, 'smoke.failed');
    return c.json(body, 503);
  }
  return c.json(body);
}

// Smoke 4: operation_manifest doesn't have an unbounded quarantine
// queue. If quarantined rows pile up, recovery is broken — a deploy
// shouldn't promote.
async function manifestQuarantineBounded(c: Context): Promise<Response> {
  const QUARANTINE_THRESHOLD = 10;
  try {
    const count = await countByStatus('quarantined');
    const ok = count < QUARANTINE_THRESHOLD;
    const body: SmokeBody = {
      status: ok ? 'ok' : 'degraded',
      check: 'manifest-quarantine-bounded',
      detail: { quarantined_count: count, threshold: QUARANTINE_THRESHOLD },
    };
    if (!ok) {
      logger.warn({ check: 'manifest-quarantine-bounded', count }, 'smoke.failed');
      return c.json(body, 503);
    }
    return c.json(body);
  } catch (err) {
    const detail = { error: err instanceof Error ? err.message : String(err) };
    logger.error({ check: 'manifest-quarantine-bounded', ...detail }, 'smoke.error');
    return c.json({ status: 'degraded', check: 'manifest-quarantine-bounded', detail }, 503);
  }
}

// Smoke 5: contract violation rate is bounded across all contracts.
// Catches "covenant is firing too much" cases that individual
// budget-exhausted alarms might miss because each individual
// contract is below its own threshold but the aggregate is high.
async function contractViolationsBounded(c: Context): Promise<Response> {
  const TOTAL_THRESHOLD_PER_HOUR = 50;
  try {
    const env = process.env.NODE_ENV === 'production' ? 'prod' : 'staging';
    // Aggregate across all contracts; query by checking the union of
    // recent violations. countRecentViolations is per-contract; for
    // the aggregate we'd need a different query. V1: take known
    // contracts (covenant has only the Baton egress contract today;
    // expand as more contracts register).
    const batonShape = await countRecentViolations({
      contractId: 'reeve.baton.event.shape',
      environment: env,
      windowMs: 60 * 60_000,
    });
    const total = batonShape;
    const ok = total < TOTAL_THRESHOLD_PER_HOUR;
    const body: SmokeBody = {
      status: ok ? 'ok' : 'degraded',
      check: 'contract-violations-bounded',
      detail: { total_per_hour: total, threshold: TOTAL_THRESHOLD_PER_HOUR, env },
    };
    if (!ok) {
      logger.warn({ check: 'contract-violations-bounded', total }, 'smoke.failed');
      return c.json(body, 503);
    }
    return c.json(body);
  } catch (err) {
    const detail = { error: err instanceof Error ? err.message : String(err) };
    logger.error({ check: 'contract-violations-bounded', ...detail }, 'smoke.error');
    return c.json({ status: 'degraded', check: 'contract-violations-bounded', detail }, 503);
  }
}

export function smokeRoutes(): Hono {
  const app = new Hono();
  app.get('/audit-chain-intact', auditChainIntact);
  app.get('/stack-mode-nominal', stackModeNominal);
  app.get('/registries-populated', registriesPopulated);
  app.get('/manifest-quarantine-bounded', manifestQuarantineBounded);
  app.get('/contract-violations-bounded', contractViolationsBounded);
  return app;
}
