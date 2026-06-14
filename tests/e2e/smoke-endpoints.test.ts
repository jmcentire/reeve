// Slice 8 — smoke endpoint tests. End-to-end via the HTTP layer.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { __test_clearAlarmRegistry, registerAlarm } from '../../src/alarms/index.js';
import { __test_clearCanaryRegistry, registerCanaryThreshold } from '../../src/canary/index.js';
import { __test_clearSystemModeCache } from '../../src/observability/stack-health/index.js';
import { closeAuthPool } from '../../src/persistence/auth-pool.js';
import { getPool } from '../../src/persistence/pool.js';
import { writeSystemMode } from '../../src/persistence/stack-health.js';
import { buildApp } from '../../src/web/server.js';
import { closeAllPools, registerTestHooks } from '../integration/_helpers/db-test-fixtures.js';

registerTestHooks();

beforeEach(async () => {
  __test_clearAlarmRegistry();
  __test_clearCanaryRegistry();
  __test_clearSystemModeCache();
  await getPool().query('TRUNCATE TABLE alarm_state');
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const VALID_THRESHOLD = {
  endpointId: 'test.endpoint',
  errorRateMaxPct: 2.0,
  p99LatencyMaxMs: 1_000,
  sampleWindowMs: 5 * 60_000,
  minObservations: 30,
};

describe('GET /smoke/audit-chain-intact', () => {
  it('returns 200 ok with sampled count', async () => {
    const app = buildApp();
    const res = await app.request('/smoke/audit-chain-intact');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; check: string };
    expect(body.status).toBe('ok');
    expect(body.check).toBe('audit-chain-intact');
  });
});

describe('GET /smoke/auth-role-grants', () => {
  it('returns 200 when the auth pool is the catalogued reeve_auth role', async () => {
    const app = buildApp();
    const res = await app.request('/smoke/auth-role-grants');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; check: string };
    expect(body.status).toBe('ok');
    expect(body.check).toBe('auth-role-grants');
  });
});

describe('GET /smoke/stack-mode-nominal', () => {
  it('returns 200 when system_mode is fresh and safe', async () => {
    await writeSystemMode({
      mode: 'safe',
      stackState: { baton: 'healthy' },
      derivedBy: 'smoke-test',
    });
    __test_clearSystemModeCache();
    const app = buildApp();
    const res = await app.request('/smoke/stack-mode-nominal');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('ok');
  });

  it('returns 503 when system_mode is manual-only', async () => {
    await writeSystemMode({
      mode: 'manual-only',
      stackState: { baton: 'unreachable', tessera: 'unreachable' },
      derivedBy: 'smoke-test',
    });
    __test_clearSystemModeCache();
    const app = buildApp();
    const res = await app.request('/smoke/stack-mode-nominal');
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; detail: { mode: string } };
    expect(body.status).toBe('degraded');
    expect(body.detail.mode).toBe('manual-only');
  });

  it('returns 503 when system_mode is stale', async () => {
    await writeSystemMode({
      mode: 'safe',
      stackState: {},
      derivedBy: 'smoke-test',
    });
    await getPool().query(
      "UPDATE system_mode SET derived_at = now() - interval '120 seconds' WHERE id = 'current'",
    );
    __test_clearSystemModeCache();
    const app = buildApp();
    const res = await app.request('/smoke/stack-mode-nominal');
    expect(res.status).toBe(503);
    const body = (await res.json()) as { detail: { stale: boolean } };
    expect(body.detail.stale).toBe(true);
  });
});

describe('GET /smoke/registries-populated', () => {
  it('returns 200 when both registries have entries', async () => {
    registerCanaryThreshold(VALID_THRESHOLD);
    registerAlarm({
      id: 'test.alarm',
      description: 'test',
      query: async () => ({ value: 0 }),
      predicate: () => false,
      action: { kind: 'log-only' },
      cooldownMs: 60_000,
    });
    const app = buildApp();
    const res = await app.request('/smoke/registries-populated');
    expect(res.status).toBe(200);
  });

  it('returns 503 when registries are empty', async () => {
    const app = buildApp();
    const res = await app.request('/smoke/registries-populated');
    expect(res.status).toBe(503);
    const body = (await res.json()) as {
      status: string;
      detail: { canary_thresholds: number; alarms: number };
    };
    expect(body.status).toBe('degraded');
    expect(body.detail.canary_thresholds).toBe(0);
    expect(body.detail.alarms).toBe(0);
  });
});
