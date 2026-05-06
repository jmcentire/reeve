// Slice 0.5 — stack-health integration tests. Real Postgres.
//
// Forced failures at every contract boundary:
//   1. recordComponentHealth writes a row.
//   2. runAggregatorOnce with all-healthy → mode='safe'.
//   3. runAggregatorOnce with baton unreachable → mode='baton-paused'.
//   4. runAggregatorOnce with 2 critical down → mode='manual-only'.
//   5. Cooldown: upgrade held for 30s, then released.
//   6. getSystemMode returns stale=true after threshold.
//   7. getSystemMode returns stale=false right after a fresh derivation.
//   8. Worst-state-wins across instances (one healthy + one unreachable
//      → unreachable).

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  __test_clearSystemModeCache,
  getSystemMode,
  recordComponentHealth,
  runAggregatorOnce,
} from '../../../src/observability/stack-health/index.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { getPool } from '../../../src/persistence/pool.js';
import {
  readSystemMode,
  recordComponentHealthRow,
  writeSystemMode,
} from '../../../src/persistence/stack-health.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

beforeEach(async () => {
  // Clean both tables for deterministic per-test state.
  await getPool().query('TRUNCATE TABLE component_health');
  await getPool().query(
    "UPDATE system_mode SET mode = 'safe', stack_state = '{}'::jsonb, derived_at = now(), derived_by = 'test-reset' WHERE id = 'current'",
  );
  __test_clearSystemModeCache();
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('recordComponentHealth — writes a row best-effort', () => {
  it('writes an observation that the aggregator can read', async () => {
    await recordComponentHealth('baton', 'unreachable', 'ECONNREFUSED');
    const r = await getPool().query<{ component: string; state: string }>(
      "SELECT component, state FROM component_health WHERE component = 'baton'",
    );
    expect(r.rows.length).toBeGreaterThanOrEqual(1);
    expect(r.rows[0]?.state).toBe('unreachable');
  });
});

describe('runAggregatorOnce — derives from latest observations', () => {
  it("everything healthy → mode='safe'", async () => {
    await recordComponentHealth('baton', 'healthy');
    await recordComponentHealth('tessera', 'healthy');
    const r = await runAggregatorOnce();
    expect(r.newMode).toBe('safe');
  });

  it("baton unreachable → mode='baton-paused'", async () => {
    await recordComponentHealth('baton', 'unreachable', 'down');
    const r = await runAggregatorOnce();
    expect(r.newMode).toBe('baton-paused');
  });

  it("2 critical components down → mode='manual-only'", async () => {
    await recordComponentHealth('baton', 'unreachable');
    await recordComponentHealth('tessera', 'unreachable');
    const r = await runAggregatorOnce();
    expect(r.newMode).toBe('manual-only');
  });

  it('worst-state-wins across instances', async () => {
    // Manually insert observations from two different instance ids.
    await recordComponentHealthRow({
      instanceId: 'instance-A',
      component: 'baton',
      state: 'healthy',
    });
    await recordComponentHealthRow({
      instanceId: 'instance-B',
      component: 'baton',
      state: 'unreachable',
    });
    const r = await runAggregatorOnce();
    expect(r.newMode).toBe('baton-paused');
  });
});

describe('runAggregatorOnce — cooldown holds upgrade', () => {
  it('upgrade from manual-only to safe is held within cooldown', async () => {
    // Seed a previous state of manual-only that is "5 seconds old".
    await writeSystemMode({
      mode: 'manual-only',
      stackState: { baton: 'unreachable', tessera: 'unreachable' },
      derivedBy: 'test-seed',
    });
    // Pretend everything recovered.
    await recordComponentHealth('baton', 'healthy');
    await recordComponentHealth('tessera', 'healthy');
    // Run aggregator immediately (cooldown active).
    const r = await runAggregatorOnce({ cooldownMs: 30_000 });
    expect(r.newMode).toBe('manual-only');
    expect(r.cooldownActive).toBe(true);
  });

  it('upgrade applies after cooldown expires', async () => {
    await writeSystemMode({
      mode: 'manual-only',
      stackState: { baton: 'unreachable', tessera: 'unreachable' },
      derivedBy: 'test-seed',
    });
    await recordComponentHealth('baton', 'healthy');
    await recordComponentHealth('tessera', 'healthy');
    // Pass `now` 31 seconds in the future.
    const r = await runAggregatorOnce({
      cooldownMs: 30_000,
      now: new Date(Date.now() + 31_000),
    });
    expect(r.newMode).toBe('safe');
    expect(r.cooldownActive).toBe(false);
  });

  it('held upgrade preserves the original derived_at so cooldown can expire', async () => {
    const seededAt = new Date(Date.now() - 5_000);
    await writeSystemMode({
      mode: 'manual-only',
      stackState: { baton: 'unreachable', tessera: 'unreachable' },
      derivedBy: 'test-seed',
      derivedAt: seededAt,
    });
    await recordComponentHealth('baton', 'healthy');
    await recordComponentHealth('tessera', 'healthy');

    const held = await runAggregatorOnce({
      cooldownMs: 30_000,
      now: new Date(seededAt.getTime() + 10_000),
    });
    expect(held.newMode).toBe('manual-only');
    expect(held.cooldownActive).toBe(true);
    expect((await readSystemMode())?.derivedAt.toISOString()).toBe(seededAt.toISOString());

    const released = await runAggregatorOnce({
      cooldownMs: 30_000,
      now: new Date(seededAt.getTime() + 31_000),
    });
    expect(released.newMode).toBe('safe');
    expect(released.cooldownActive).toBe(false);
  });
});

describe('getSystemMode — staleness detection', () => {
  it('returns stale=true when derived_at is older than threshold', async () => {
    // Seed system_mode then manually backdate derived_at past the threshold.
    await writeSystemMode({
      mode: 'safe',
      stackState: {},
      derivedBy: 'test',
    });
    await getPool().query(
      "UPDATE system_mode SET derived_at = now() - interval '120 seconds' WHERE id = 'current'",
    );
    __test_clearSystemModeCache();
    const r = await getSystemMode();
    expect(r.stale).toBe(true);
  });

  it('returns stale=false right after a fresh derivation', async () => {
    await runAggregatorOnce();
    __test_clearSystemModeCache();
    const r = await getSystemMode();
    expect(r.stale).toBe(false);
  });
});

describe('forward compat — unknown component is advisory', () => {
  it('does not affect mode derivation', async () => {
    await recordComponentHealth('baton', 'healthy');
    // recordComponentHealthRow lets us write an unknown component.
    await recordComponentHealthRow({
      instanceId: 'test',
      component: 'future-component',
      state: 'unreachable',
    });
    const r = await runAggregatorOnce();
    expect(r.newMode).toBe('safe');
  });
});
