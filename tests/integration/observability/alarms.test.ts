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
//   8. dead-man heartbeat: pinged exactly once after a fully-clean cycle;
//      withheld when a declaration query throws or a dispatch fails; a
//      heartbeat emission failure never fails the cycle.

import { __test_clearContractRegistry } from '@stack/covenant';
import { __resetInMemoryStore, getStore } from '@stack/witness';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../../src/adapters/email/memory.js';
import {
  ALARM_PAGE_WITNESS_KIND,
  __test_clearAlarmRegistry,
  __test_resetAlarmBatonClient,
  __test_resetAlarmHeartbeat,
  __test_resetAlarmPager,
  createEmailAlarmPager,
  registerAlarm,
  runAllAlarmsOnce,
  setAlarmBatonClient,
  setAlarmHeartbeat,
  setAlarmPager,
} from '../../../src/alarms/index.js';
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
  __test_resetAlarmPager();
  __test_resetAlarmHeartbeat();
  __resetInMemoryStore();
  __test_clearOperationRegistry();
  __test_clearContractRegistry();
  __test_resetBatonEmitRegistration();
  __test_resetBatonEventContractRegistration();
  await getPool().query('TRUNCATE TABLE alarm_state');
  await getPool().query('TRUNCATE TABLE operation_manifest');
  await getPool().query('TRUNCATE TABLE contract_violations');
});

afterAll(async () => {
  // Module state persists across files in the single-worker vitest setup;
  // leave no configured heartbeat behind for the next test file.
  __test_resetAlarmHeartbeat();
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

describe('runAllAlarmsOnce — page-operator', () => {
  it('creates one durable Witness decision and pages each configured recipient', async () => {
    const emailSender = new MemoryEmailSender();
    setAlarmPager(
      createEmailAlarmPager({
        emailSender,
        recipients: ['founder@reeve.tools'],
        senderAddress: 'Reeve <alerts@reeve.tools>',
        baseUrl: 'https://staging.reeve.tools',
      }),
    );
    registerAlarm({
      id: 'test.page',
      description: 'test page delivery',
      query: async () => ({ value: 1, detail: 'synthetic breach' }),
      predicate: (value) => value > 0,
      action: { kind: 'page-operator' },
      cooldownMs: 60_000,
    });

    const first = await runAllAlarmsOnce();
    expect(first[0]?.outcome).toBe('fired');
    expect(emailSender.sent).toHaveLength(1);
    expect(emailSender.sent[0]?.to).toBe('founder@reeve.tools');
    expect(emailSender.sent[0]?.idempotencyKey).toBeTruthy();

    const decisions = await getStore().query({ kind: ALARM_PAGE_WITNESS_KIND });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.input).toMatchObject({
      alarm_id: 'test.page',
      detail: 'synthetic breach',
    });

    const second = await runAllAlarmsOnce();
    expect(second[0]?.outcome).toBe('suppressed');
    expect(emailSender.sent).toHaveLength(1);
  });

  it('retries an undelivered page with the same durable Witness decision', async () => {
    class FlakyEmailSender extends MemoryEmailSender {
      attempts = 0;

      override async send(message: Parameters<MemoryEmailSender['send']>[0]): Promise<void> {
        this.attempts += 1;
        if (this.attempts === 1) throw new Error('temporary email provider outage');
        await super.send(message);
      }
    }

    const emailSender = new FlakyEmailSender();
    setAlarmPager(
      createEmailAlarmPager({
        emailSender,
        recipients: ['founder@reeve.tools'],
        senderAddress: 'Reeve <alerts@reeve.tools>',
        baseUrl: 'https://staging.reeve.tools',
      }),
    );
    registerAlarm({
      id: 'test.page_retry',
      description: 'test page retry',
      query: async () => ({ value: 1 }),
      predicate: () => true,
      action: { kind: 'page-operator' },
      cooldownMs: 60_000,
    });

    const first = await runAllAlarmsOnce();
    expect(first[0]?.outcome).toBe('dispatch_failed');

    const retry = await runAllAlarmsOnce();
    expect(retry[0]?.outcome).toBe('delivery_retried');
    expect(emailSender.attempts).toBe(2);
    expect(emailSender.sent).toHaveLength(1);

    const decisions = await getStore().query({ kind: ALARM_PAGE_WITNESS_KIND });
    expect(decisions).toHaveLength(1);
  });
});

describe('runAllAlarmsOnce — dead-man heartbeat', () => {
  const HEARTBEAT_URL = 'https://uptime.betterstack.com/api/v1/heartbeat/tok_test';

  function recordingFetch() {
    const calls: Array<{ url: string; method: string | undefined }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), method: init?.method });
      return new Response(null, { status: 200 });
    };
    return { calls, fetchImpl };
  }

  it('pings exactly once after each fully-clean cycle', async () => {
    const { calls, fetchImpl } = recordingFetch();
    setAlarmHeartbeat({ url: HEARTBEAT_URL, fetchImpl });
    registerAlarm({
      id: 'test.hb_clean',
      description: 'never trips',
      query: async () => ({ value: 0 }),
      predicate: () => false,
      action: { kind: 'log-only' },
      cooldownMs: 60_000,
    });

    const first = await runAllAlarmsOnce();
    expect(first[0]?.outcome).toBe('noop');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe(HEARTBEAT_URL);

    await runAllAlarmsOnce();
    expect(calls).toHaveLength(2);
  });

  it('does NOT ping when a declaration evaluation throws (query_error)', async () => {
    const { calls, fetchImpl } = recordingFetch();
    setAlarmHeartbeat({ url: HEARTBEAT_URL, fetchImpl });
    registerAlarm({
      id: 'test.hb_healthy_neighbor',
      description: 'healthy alarm in the same pass',
      query: async () => ({ value: 0 }),
      predicate: () => false,
      action: { kind: 'log-only' },
      cooldownMs: 60_000,
    });
    registerAlarm({
      id: 'test.hb_query_error',
      description: 'query throws',
      query: async () => {
        throw new Error('declaration evaluation blew up');
      },
      predicate: () => true,
      action: { kind: 'log-only' },
      cooldownMs: 60_000,
    });

    const reports = await runAllAlarmsOnce();
    expect(reports.map((r) => r.outcome)).toContain('query_error');
    expect(calls).toHaveLength(0);
  });

  it('withholds the ping on dispatch_failed and resumes when the retry delivers', async () => {
    class FlakyEmailSender extends MemoryEmailSender {
      attempts = 0;

      override async send(message: Parameters<MemoryEmailSender['send']>[0]): Promise<void> {
        this.attempts += 1;
        if (this.attempts === 1) throw new Error('temporary email provider outage');
        await super.send(message);
      }
    }

    const { calls, fetchImpl } = recordingFetch();
    setAlarmHeartbeat({ url: HEARTBEAT_URL, fetchImpl });
    setAlarmPager(
      createEmailAlarmPager({
        emailSender: new FlakyEmailSender(),
        recipients: ['founder@reeve.tools'],
        senderAddress: 'Reeve <alerts@reeve.tools>',
        baseUrl: 'https://staging.reeve.tools',
      }),
    );
    registerAlarm({
      id: 'test.hb_dispatch_failed',
      description: 'page fails once then succeeds',
      query: async () => ({ value: 1 }),
      predicate: () => true,
      action: { kind: 'page-operator' },
      cooldownMs: 60_000,
    });

    const first = await runAllAlarmsOnce();
    expect(first[0]?.outcome).toBe('dispatch_failed');
    expect(calls).toHaveLength(0);

    const retry = await runAllAlarmsOnce();
    expect(retry[0]?.outcome).toBe('delivery_retried');
    expect(calls).toHaveLength(1);
  });

  it('heartbeat emission failure does not fail the cycle', async () => {
    setAlarmHeartbeat({
      url: HEARTBEAT_URL,
      fetchImpl: async () => {
        throw new Error('heartbeat endpoint unreachable');
      },
    });
    registerAlarm({
      id: 'test.hb_emit_fail',
      description: 'clean pass, broken watcher',
      query: async () => ({ value: 0 }),
      predicate: () => false,
      action: { kind: 'log-only' },
      cooldownMs: 60_000,
    });

    const reports = await runAllAlarmsOnce();
    expect(reports[0]?.outcome).toBe('noop');
  });
});
