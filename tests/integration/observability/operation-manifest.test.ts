// Slice 2.5 — operation manifest contract tests.
//
// Forced failures at every contract boundary:
//   1. recordOperation refuses an unregistered opKind.
//   2. Successful op moves intent → in_flight → done in the manifest.
//   3. Throwing op marks failed; manifest preserves error message.
//   4. SIGKILL-equivalent (the wrap fn never returns; we read the
//      manifest before fn completes) leaves intent/in_flight; reconciler
//      picks it up.
//   5. RecoveryStrategy: idempotent_retry — reconciler re-executes;
//      mark done.
//   6. RecoveryStrategy: check_then_retry returning 'done' — reconciler
//      marks done WITHOUT re-executing.
//   7. RecoveryStrategy: check_then_retry returning 'not_started' —
//      reconciler executes, marks done.
//   8. RecoveryStrategy: reconcile returning 'unknown' — reconciler
//      marks quarantined.
//   9. RecoveryStrategy: quarantine — reconciler marks quarantined
//      without invoking anything.
//   10. Graceful shutdown waits for in-flight, returns drained when
//       complete.
//   11. Graceful shutdown deadline expires with rows still in flight;
//       returns drained=false and the caller exits.
//   12. Reconciler quarantines unregistered opKind rows (defense in
//       depth — a deploy that drops a kind doesn't cause auto-action).

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OperationOwnershipLost,
  __test_resetDraining,
  beginGracefulShutdown,
  reconcileStaleOperations,
  recordOperation,
  registerOperation,
} from '../../../src/observability/operations/index.js';
import { __test_clearOperationRegistry } from '../../../src/observability/operations/registry.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  claimAndStart,
  countByStatus,
  listInFlightForInstance,
} from '../../../src/persistence/operation-manifest.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

beforeEach(() => {
  __test_clearOperationRegistry();
  __test_resetDraining();
});

afterEach(async () => {
  // Make sure no test leaks the draining flag into another.
  __test_resetDraining();
});

const TEST_INSTANCE = 'test-instance-2-5';

describe('recordOperation — registration validation', () => {
  it('refuses an unregistered opKind', async () => {
    const result = await recordOperation({
      opId: 'op-unregistered-1',
      opKind: 'never.registered',
      payload: {},
      fn: async () => 'should-not-run',
    }).catch((e: Error) => e);
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toMatch(/never\.registered/);
    expect((result as Error).message).toMatch(/not registered/);
  });
});

describe('recordOperation — intent → in_flight → done lifecycle', () => {
  it('marks done when fn returns cleanly', async () => {
    registerOperation({
      opKind: 'test.simple',
      execute: async () => 'execute',
      recovery: { kind: 'idempotent_retry' },
    });
    const before = await countByStatus('done');
    const result = await recordOperation({
      opId: 'op-simple-1',
      opKind: 'test.simple',
      payload: { x: 1 },
      fn: async () => 'success',
    });
    expect(result).toBe('success');
    expect(await countByStatus('done')).toBe(before + 1);
  });

  it('marks failed when fn throws, preserving the error message', async () => {
    registerOperation({
      opKind: 'test.fail',
      execute: async () => 'execute',
      recovery: { kind: 'idempotent_retry' },
    });
    const result = await recordOperation({
      opId: 'op-fail-1',
      opKind: 'test.fail',
      payload: {},
      fn: async () => {
        throw new Error('boom');
      },
    }).catch((e: Error) => e);
    expect((result as Error).message).toBe('boom');
    expect(await countByStatus('failed')).toBeGreaterThanOrEqual(1);
  });
});

describe('recordOperation — racing callers (sim-flagged race fix)', () => {
  it('second caller with same op_id sees OperationOwnershipLost', async () => {
    registerOperation({
      opKind: 'test.race',
      execute: async () => 'race',
      recovery: { kind: 'idempotent_retry' },
    });
    // First caller wins the claim.
    const first = recordOperation({
      opId: 'op-race-1',
      opKind: 'test.race',
      payload: {},
      fn: async () => {
        await new Promise((r) => setTimeout(r, 100));
        return 'first';
      },
    });
    // Second caller races immediately. claimAndStart's ON CONFLICT
    // DO NOTHING refuses; second sees OperationOwnershipLost.
    const secondPromise = recordOperation({
      opId: 'op-race-1',
      opKind: 'test.race',
      payload: {},
      fn: async () => 'second',
    }).catch((e: Error) => e);

    const [r1, r2] = await Promise.all([first, secondPromise]);
    expect(r1).toBe('first');
    expect(r2).toBeInstanceOf(OperationOwnershipLost);
  });
});

describe('reconciler — sim-flagged "slow not dead" race', () => {
  it("original owner's markDone returns false after reconciler claimed it", async () => {
    let executions = 0;
    registerOperation({
      opKind: 'test.slow_not_dead',
      execute: async () => {
        executions++;
        return 'reconciler-execution';
      },
      recovery: { kind: 'idempotent_retry' },
    });
    const ORIGINAL_OWNER = 'original-instance-A';
    // Original owner writes intent (active row, current_owner = 'original-instance-A').
    await claimAndStart({
      instanceId: ORIGINAL_OWNER,
      opId: 'op-snd-1',
      opKind: 'test.slow_not_dead',
      payload: {},
    });
    // Reconciler runs (different reconcilerId), claims the row,
    // re-executes the op, and marks done.
    const reports = await reconcileStaleOperations({
      olderThanMs: 0,
      limit: 10,
      reconcilerId: 'reconciler-instance-B',
    });
    const r = reports.find((x) => x.opId === 'op-snd-1');
    expect(r?.verdict).toBe('recovered');
    expect(executions).toBe(1);

    // Now the original owner finally wakes up (it was just slow).
    // It tries to markDone — but ownership was reassigned to the
    // reconciler. markDone should return false (lost ownership).
    const { markDone } = await import('../../../src/persistence/operation-manifest.js');
    const won = await markDone('op-snd-1', ORIGINAL_OWNER);
    expect(won).toBe(false);
  });
});

describe('manifest — direct row inspection (simulated SIGKILL)', () => {
  it('an intent row without a corresponding done is visible to listInFlightForInstance', async () => {
    // Simulate the case where SIGTERM/SIGKILL fires between intent
    // and done: directly insert intent + mark in_flight, never mark
    // done. listInFlightForInstance must surface the row.
    await claimAndStart({
      instanceId: TEST_INSTANCE,
      opId: 'op-stranded-1',
      opKind: 'test.stranded',
      payload: { left_in_flight: true },
    });
    const rows = await listInFlightForInstance(TEST_INSTANCE);
    const stranded = rows.find((r) => r.opId === 'op-stranded-1');
    expect(stranded).toBeDefined();
    expect(stranded?.status).toBe('in_flight');
  });
});

describe('reconciler — idempotent_retry strategy', () => {
  it('re-executes the op and marks done', async () => {
    let executions = 0;
    registerOperation({
      opKind: 'test.idempotent',
      execute: async () => {
        executions++;
        return 'reran';
      },
      recovery: { kind: 'idempotent_retry' },
    });
    // Simulate stranded row.
    await claimAndStart({
      instanceId: TEST_INSTANCE,
      opId: 'op-idem-1',
      opKind: 'test.idempotent',
      payload: { name: 'reeve' },
    });
    // Force the row to look stale by passing olderThanMs=0.
    const reports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });
    const r = reports.find((x) => x.opId === 'op-idem-1');
    expect(r?.verdict).toBe('recovered');
    expect(executions).toBeGreaterThanOrEqual(1);
  });
});

describe('reconciler — check_then_retry strategy', () => {
  it("'done' verdict skips execute and marks done", async () => {
    let executions = 0;
    registerOperation({
      opKind: 'test.check_done',
      execute: async () => {
        executions++;
        return 'should-not-run';
      },
      recovery: {
        kind: 'check_then_retry',
        check: async () => 'done',
      },
    });
    await claimAndStart({
      instanceId: TEST_INSTANCE,
      opId: 'op-cd-1',
      opKind: 'test.check_done',
      payload: {},
    });
    const reports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });
    const r = reports.find((x) => x.opId === 'op-cd-1');
    expect(r?.verdict).toBe('recovered');
    expect(r?.probeOutcome).toBe('done');
    expect(executions).toBe(0);
  });

  it("'not_started' verdict re-executes and marks done", async () => {
    let executions = 0;
    registerOperation({
      opKind: 'test.check_notstarted',
      execute: async () => {
        executions++;
        return 'reran';
      },
      recovery: {
        kind: 'check_then_retry',
        check: async () => 'not_started',
      },
    });
    await claimAndStart({
      instanceId: TEST_INSTANCE,
      opId: 'op-cns-1',
      opKind: 'test.check_notstarted',
      payload: {},
    });
    const reports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });
    const r = reports.find((x) => x.opId === 'op-cns-1');
    expect(r?.verdict).toBe('recovered');
    expect(r?.probeOutcome).toBe('not_started');
    expect(executions).toBe(1);
  });

  it("'unknown' verdict quarantines without re-executing", async () => {
    let executions = 0;
    registerOperation({
      opKind: 'test.reconcile_unknown',
      execute: async () => {
        executions++;
        return 'should-not-run';
      },
      recovery: {
        kind: 'reconcile',
        reconcile: async () => 'unknown',
      },
    });
    await claimAndStart({
      instanceId: TEST_INSTANCE,
      opId: 'op-ru-1',
      opKind: 'test.reconcile_unknown',
      payload: {},
    });
    const reports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });
    const r = reports.find((x) => x.opId === 'op-ru-1');
    expect(r?.verdict).toBe('quarantined');
    expect(r?.probeOutcome).toBe('unknown');
    expect(executions).toBe(0);
  });
});

describe('reconciler — quarantine strategy', () => {
  it('always quarantines without invoking execute or check', async () => {
    let executions = 0;
    registerOperation({
      opKind: 'test.always_quarantine',
      execute: async () => {
        executions++;
        return 'should-not-run';
      },
      recovery: { kind: 'quarantine' },
    });
    await claimAndStart({
      instanceId: TEST_INSTANCE,
      opId: 'op-q-1',
      opKind: 'test.always_quarantine',
      payload: {},
    });
    const reports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });
    const r = reports.find((x) => x.opId === 'op-q-1');
    expect(r?.verdict).toBe('quarantined');
    expect(executions).toBe(0);
  });
});

describe('reconciler — defense in depth: unregistered opKind quarantines', () => {
  it("quarantines a row whose opKind isn't currently registered", async () => {
    // Note: this test deliberately does NOT register the kind. Simulates
    // a deploy that dropped support for an old kind while old rows linger.
    await claimAndStart({
      instanceId: TEST_INSTANCE,
      opId: 'op-orphan-1',
      opKind: 'test.removed_in_deploy',
      payload: {},
    });
    const reports = await reconcileStaleOperations({ olderThanMs: 0, limit: 10 });
    const r = reports.find((x) => x.opId === 'op-orphan-1');
    expect(r?.verdict).toBe('unregistered');
  });
});

describe('graceful shutdown — happy path drain', () => {
  it('returns drained=true when no in-flight rows exist', async () => {
    const result = await beginGracefulShutdown({
      deadlineMs: 1000,
      pgBoss: null,
      pollMs: 50,
    });
    expect(result.drained).toBe(true);
    expect(result.remainingInFlight).toBe(0);
  });
});

describe('graceful shutdown — deadline expiry', () => {
  it('returns drained=false when in-flight rows persist past deadline', async () => {
    // The shutdown handler reads ITS OWN instance_id (FLY_MACHINE_ID
    // or HOSTNAME). To make this test deterministic we insert the row
    // under that same id.
    const realInstanceId =
      process.env.FLY_MACHINE_ID ?? process.env.HOSTNAME ?? `local-${process.pid}`;
    await claimAndStart({
      instanceId: realInstanceId,
      opId: 'op-stuck-1',
      opKind: 'test.stuck',
      payload: {},
    });

    const result = await beginGracefulShutdown({
      deadlineMs: 200,
      pgBoss: null,
      pollMs: 50,
    });

    expect(result.drained).toBe(false);
    expect(result.remainingInFlight).toBeGreaterThanOrEqual(1);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(180);
  });
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});
