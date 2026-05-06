// Slice 6.5 — sub-threshold trace sampling tests.
//
// Forced failures at every contract boundary:
//   1. withTrace with forceSample=false runs fn() unwrapped; nothing
//      persisted; recordTraceEntry inside is a no-op.
//   2. withTrace with forceSample=true runs fn() in a sampled context;
//      recordTraceEntry inside appends; one row persisted on completion.
//   3. Aegis-wrapped calls inside a sampled trace append entries
//      automatically (slice 6.5 → slice 2 wire).
//   4. Nested withTrace doesn't double-persist (one row per top-level).
//   5. Outcome reflects fn outcome ('error' on throw).
//   6. Persistence failure does not bubble to caller.
//   7. querySampledTraces filters by tenantId / op / outcome.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { withResourceBudget } from '../../../src/observability/aegis/index.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { getPool } from '../../../src/persistence/pool.js';
import {
  __test_getActiveBufferEntries,
  querySampledTraces,
  recordTraceEntry,
  withTrace,
} from '../../../src/tracing/index.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

beforeEach(async () => {
  await getPool().query('TRUNCATE TABLE trace_samples');
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('withTrace — not sampled', () => {
  it('runs fn unwrapped and persists nothing', async () => {
    let observedBuffer: ReturnType<typeof __test_getActiveBufferEntries>;
    await withTrace({ op: 'test.unsampled', forceSample: false }, async () => {
      observedBuffer = __test_getActiveBufferEntries();
      recordTraceEntry({
        component: 'test',
        op: 'no-op',
        elapsedMs: 10,
        outcome: 'ok',
      });
    });
    expect(observedBuffer).toBeUndefined();
    const traces = await querySampledTraces({ op: 'test.unsampled' });
    expect(traces).toHaveLength(0);
  });
});

describe('withTrace — sampled', () => {
  it('persists one row with collected entries', async () => {
    await withTrace({ op: 'test.sampled', forceSample: true }, async () => {
      recordTraceEntry({
        component: 'test',
        op: 'inner-1',
        elapsedMs: 5,
        outcome: 'ok',
      });
      recordTraceEntry({
        component: 'test',
        op: 'inner-2',
        elapsedMs: 12,
        outcome: 'fallback',
      });
    });
    const traces = await querySampledTraces({ op: 'test.sampled' });
    expect(traces).toHaveLength(1);
    expect(traces[0]?.outcome).toBe('ok');
    expect(traces[0]?.entries).toHaveLength(2);
    expect(traces[0]?.entries[0]?.op).toBe('inner-1');
  });

  it('records outcome=error when fn throws', async () => {
    await withTrace({ op: 'test.error', forceSample: true }, async () => {
      throw new Error('boom');
    }).catch(() => undefined);
    const traces = await querySampledTraces({ op: 'test.error' });
    expect(traces).toHaveLength(1);
    expect(traces[0]?.outcome).toBe('error');
  });
});

describe('aegis → tracing wire', () => {
  it('aegis calls inside a sampled trace append entries', async () => {
    await withTrace({ op: 'test.aegis_wire', forceSample: true }, async () => {
      // Two aegis-wrapped calls inside the trace.
      await withResourceBudget(
        {
          budget: { timeoutMs: 1000, signalRespecting: true },
          tags: { component: 'test', op: 'inner_a' },
          primaryResourceClass: 'cpu',
        },
        async () => 1,
      );
      await withResourceBudget(
        {
          budget: { timeoutMs: 1000, signalRespecting: true },
          tags: { component: 'test', op: 'inner_b' },
          primaryResourceClass: 'cpu',
        },
        async () => 2,
      );
    });

    const traces = await querySampledTraces({ op: 'test.aegis_wire' });
    expect(traces).toHaveLength(1);
    const entries = traces[0]?.entries ?? [];
    const ops = entries.map((e) => e.op);
    expect(ops).toContain('inner_a');
    expect(ops).toContain('inner_b');
  });
});

describe('withTrace — nested reuses outer buffer', () => {
  it('persists exactly one row for nested withTrace calls', async () => {
    await withTrace({ op: 'test.outer', forceSample: true }, async () => {
      recordTraceEntry({ component: 'test', op: 'outer-entry', elapsedMs: 1, outcome: 'ok' });
      // Nested — inner withTrace must not start a new context.
      await withTrace({ op: 'test.inner', forceSample: true }, async () => {
        recordTraceEntry({
          component: 'test',
          op: 'inner-entry',
          elapsedMs: 1,
          outcome: 'ok',
        });
      });
    });
    const outerTraces = await querySampledTraces({ op: 'test.outer' });
    const innerTraces = await querySampledTraces({ op: 'test.inner' });
    expect(outerTraces).toHaveLength(1);
    expect(innerTraces).toHaveLength(0);
    // Both entries land on the outer trace's buffer.
    expect(outerTraces[0]?.entries.map((e) => e.op)).toEqual(['outer-entry', 'inner-entry']);
  });
});

describe('querySampledTraces — filtering', () => {
  it('filters by op + outcome', async () => {
    await withTrace({ op: 'test.filter.a', forceSample: true }, async () => {
      throw new Error('a-fail');
    }).catch(() => undefined);
    await withTrace({ op: 'test.filter.b', forceSample: true }, async () => undefined);

    const errors = await querySampledTraces({ outcome: 'error' });
    expect(errors.some((t) => t.op === 'test.filter.a')).toBe(true);
    expect(errors.some((t) => t.op === 'test.filter.b')).toBe(false);

    const oks = await querySampledTraces({ outcome: 'ok' });
    expect(oks.some((t) => t.op === 'test.filter.b')).toBe(true);
  });
});
