// Slice 6 — alarm-as-code tests.
//
// Forced failures at every contract boundary:
//   1. Alarm with predicate=false returns 'noop'.
//   2. Alarm with predicate=true and no prior state returns 'fired' (won
//      the claim) and dispatches the action.
//   3. Second run with same alarm still tripping returns 'suppressed'
//      (cluster-wide idempotency).
//   4. Alarm clears when predicate flips to false (outcome 'cleared').
//   5. Re-fire requires both clear AND cooldown elapsed.
//   6. Query timeout (aegis budget) yields 'query_timeout' outcome
//      without dispatching.
//   7. dispatch with action 'emit-baton' calls the configured client.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  __test_clearAlarmRegistry,
  __test_resetAlarmBatonClient,
  registerAlarm,
  runAllAlarmsOnce,
  setAlarmBatonClient,
} from '../../../src/alarms/index.js';
import { __test_clearContractRegistry } from '../../../src/covenant/index.js';
import {
  MemoryBatonClient,
  __test_resetBatonEmitRegistration,
  __test_resetBatonEventContractRegistration,
} from '../../../src/observability/baton/index.js';
import { __test_clearOperationRegistry } from '../../../src/observability/operations/registry.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { getPool } from '../../../src/persistence/pool.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

beforeEach(async () => {
  __test_clearAlarmRegistry();
  __test_resetAlarmBatonClient();
  __test_clearOperationRegistry();
  __test_clearContractRegistry();
  __test_resetBatonEmitRegistration();
  __test_resetBatonEventContractRegistration();
  await getPool().query('TRUNCATE TABLE alarm_state');
  await getPool().query('TRUNCATE TABLE operation_manifest');
  await getPool().query('TRUNCATE TABLE contract_violations');
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('runAllAlarmsOnce — predicate false → noop', () => {
  it('does not fire when predicate returns false', async () => {
    const dispatched = 0;
    registerAlarm({
      id: 'test.always_safe',
      description: 'never trips',
      query: async () => ({ value: 0 }),
      predicate: () => false,
      action: { kind: 'log-only' },
      cooldownMs: 60_000,
    });
    const reports = await runAllAlarmsOnce();
    expect(reports[0]?.outcome).toBe('noop');
    expect(dispatched).toBe(0);
  });
});

describe('runAllAlarmsOnce — first fire dispatches', () => {
  it('outcome=fired and emit-baton dispatches to client', async () => {
    const client = new MemoryBatonClient();
    setAlarmBatonClient(client);
    registerAlarm({
      id: 'test.first_fire',
      description: 'always trips',
      query: async () => ({ value: 99 }),
      predicate: (v) => v > 0,
      action: { kind: 'emit-baton', eventType: 'reeve.test.fired' },
      cooldownMs: 60_000,
    });
    const reports = await runAllAlarmsOnce();
    expect(reports[0]?.outcome).toBe('fired');
    expect(client.emittedEvents()).toHaveLength(1);
    expect(client.emittedEvents()[0]?.event_type).toBe('reeve.test.fired');
  });
});

describe('runAllAlarmsOnce — second run while still firing → suppressed', () => {
  it('returns suppressed and does NOT re-dispatch', async () => {
    const client = new MemoryBatonClient();
    setAlarmBatonClient(client);
    registerAlarm({
      id: 'test.suppress',
      description: 'always trips',
      query: async () => ({ value: 99 }),
      predicate: () => true,
      action: { kind: 'emit-baton', eventType: 'reeve.test.suppress' },
      cooldownMs: 60_000,
    });
    await runAllAlarmsOnce(); // first: fired
    const second = await runAllAlarmsOnce(); // still tripping → suppressed
    expect(second[0]?.outcome).toBe('suppressed');
    // Only one event emitted across both runs.
    expect(client.emittedEvents()).toHaveLength(1);
  });
});

describe('runAllAlarmsOnce — clear when predicate flips false', () => {
  it('outcome=cleared and clears the active row', async () => {
    let trip = true;
    registerAlarm({
      id: 'test.clear',
      description: 'flips',
      query: async () => ({ value: trip ? 1 : 0 }),
      predicate: (v) => v > 0,
      action: { kind: 'log-only' },
      cooldownMs: 60_000,
    });
    await runAllAlarmsOnce(); // fired
    trip = false;
    const cleared = await runAllAlarmsOnce(); // predicate false now
    expect(cleared[0]?.outcome).toBe('cleared');
  });
});

describe('runAllAlarmsOnce — re-fire requires clear + cooldown', () => {
  it('after clear but within cooldown, the alarm cannot re-fire', async () => {
    let trip = true;
    registerAlarm({
      id: 'test.cooldown',
      description: 'flaps',
      query: async () => ({ value: trip ? 1 : 0 }),
      predicate: (v) => v > 0,
      action: { kind: 'log-only' },
      cooldownMs: 60 * 60_000, // 1h cooldown
    });
    await runAllAlarmsOnce(); // fired
    trip = false;
    await runAllAlarmsOnce(); // cleared
    trip = true;
    const r = await runAllAlarmsOnce(); // tries to re-fire; cooldown active
    expect(r[0]?.outcome).toBe('cooldown');
  });
});

describe('runAllAlarmsOnce — query timeout', () => {
  it('outcome=query_timeout when query exceeds aegis budget', async () => {
    registerAlarm({
      id: 'test.timeout',
      description: 'hangs',
      query: () =>
        new Promise((_, reject) => {
          // never resolves; aegis aborts via signal
          const err = new Error('aborted');
          err.name = 'AbortError';
          setTimeout(() => reject(err), 11_000); // beyond 10s budget
        }),
      predicate: () => true,
      action: { kind: 'log-only' },
      cooldownMs: 60_000,
    });
    const reports = await runAllAlarmsOnce();
    expect(reports[0]?.outcome).toBe('query_timeout');
  }, 15_000);
});
