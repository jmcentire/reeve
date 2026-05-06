// Slice 3 — baton emit contract tests. Sim-vetted (round 1 review):
//   - Fast-path success leaves NO manifest row (lazy WAL).
//   - Aegis budget exhaustion → manifest row written via parkForReconcile.
//   - Network error / 5xx → manifest row written.
//   - 4xx (programmer error) → rethrow, NO manifest row.
//   - Reconciler with current schema_version → re-emit succeeds.
//   - Reconciler with unknown schema_version → quarantine without emit.
//   - Duplicate emit (same event_id) → marked done by reconciler
//     (Baton dedupes; idempotent_retry under the hood).

import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BATON_EMIT_OP_KIND,
  type BatonEvent,
  CURRENT_BATON_SCHEMA_VERSION,
  MemoryBatonClient,
  __test_resetBatonEmitRegistration,
  emitToBaton,
} from '../../../src/observability/baton/index.js';
import { reconcileStaleOperations } from '../../../src/observability/operations/index.js';
import { __test_clearOperationRegistry } from '../../../src/observability/operations/registry.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { countByStatus } from '../../../src/persistence/operation-manifest.js';
import { getPool } from '../../../src/persistence/pool.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

beforeEach(async () => {
  __test_clearOperationRegistry();
  __test_resetBatonEmitRegistration();
  // Truncate the manifest so leftover parked rows from prior tests in
  // this file don't cause the reconciler to sweep them into the current
  // test's view. operation_manifest is not tenant-scoped so the standard
  // tenant-table cleanup misses it.
  await getPool().query('TRUNCATE TABLE operation_manifest');
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

function buildEvent(overrides: Partial<BatonEvent> = {}): BatonEvent {
  return {
    event_id: randomUUID(),
    schema_version: CURRENT_BATON_SCHEMA_VERSION,
    event_type: 'reeve.test.event',
    occurred_at: new Date().toISOString(),
    payload: { test: true },
    ...overrides,
  };
}

describe('emitToBaton — fast path', () => {
  it('sync emit succeeds and writes NO manifest row', async () => {
    const client = new MemoryBatonClient();
    const event = buildEvent();

    const before = await countByStatus('in_flight');
    await emitToBaton(event, { client });
    const after = await countByStatus('in_flight');

    expect(after).toBe(before); // no row written
    expect(client.emittedEvents()).toHaveLength(1);
    expect(client.emittedEvents()[0]?.event_id).toBe(event.event_id);
  });
});

describe('emitToBaton — budget exhaustion → manifest', () => {
  it('aegis timeout triggers parkForReconcile', async () => {
    const client = new MemoryBatonClient();
    client.setMode({ kind: 'hang', durationMs: 5000 }); // longer than budget
    const event = buildEvent();

    const before = await countByStatus('in_flight');
    await emitToBaton(event, { client, timeoutMs: 100 });
    const after = await countByStatus('in_flight');

    expect(after).toBe(before + 1);
    // Memory client never received a "completed" event because we aborted.
    expect(client.emittedEvents()).toHaveLength(0);
  });
});

describe('emitToBaton — network error → manifest', () => {
  it('network failure writes manifest row', async () => {
    const client = new MemoryBatonClient();
    client.setMode({ kind: 'network_error', message: 'ECONNREFUSED' });
    const event = buildEvent();

    const before = await countByStatus('in_flight');
    await emitToBaton(event, { client });
    const after = await countByStatus('in_flight');

    expect(after).toBe(before + 1);
  });
});

describe('emitToBaton — server 5xx → manifest', () => {
  it('5xx writes manifest row', async () => {
    const client = new MemoryBatonClient();
    client.setMode({ kind: 'server_error', status: 503, body: 'service unavailable' });
    const event = buildEvent();

    const before = await countByStatus('in_flight');
    await emitToBaton(event, { client });
    const after = await countByStatus('in_flight');

    expect(after).toBe(before + 1);
  });
});

describe('emitToBaton — client 4xx → rethrow, no manifest', () => {
  it('4xx surfaces as BatonClientError without writing manifest', async () => {
    const client = new MemoryBatonClient();
    client.setMode({ kind: 'client_error', status: 422, body: 'bad event shape' });
    const event = buildEvent();

    const before = await countByStatus('in_flight');
    const result = await emitToBaton(event, { client }).catch((e: Error) => e);
    const after = await countByStatus('in_flight');

    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toMatch(/422/);
    expect(after).toBe(before); // no manifest row
  });
});

describe('reconciler — drains parked baton emits', () => {
  it('parked event re-emits successfully when Baton is healthy', async () => {
    const client = new MemoryBatonClient();
    client.setMode({ kind: 'network_error', message: 'down' });
    const event = buildEvent();

    // Park the event via failed sync emit.
    await emitToBaton(event, { client });
    expect(await countByStatus('in_flight')).toBeGreaterThanOrEqual(1);

    // Baton recovers.
    client.setMode({ kind: 'ok' });

    // Reconciler runs. The check_then_retry returns 'not_started' for
    // current schema_version, the reconciler invokes execute() which
    // re-emits, and marks done.
    const reports = await reconcileStaleOperations({
      olderThanMs: 0,
      limit: 50,
      reconcilerId: 'test-reconciler',
    });
    const r = reports.find((x) => x.opId === event.event_id);
    expect(r?.verdict).toBe('recovered');
    expect(r?.opKind).toBe(BATON_EMIT_OP_KIND);
    // The reconciler may sweep up rows parked by other tests in the
    // same file. Assert that OUR specific event was re-emitted.
    const ourEvent = client.emittedEvents().find((e) => e.event_id === event.event_id);
    expect(ourEvent).toBeDefined();
  });
});

describe('reconciler — unknown schema_version quarantines', () => {
  it("reconciler quarantines a parked event whose schema_version it doesn't recognize", async () => {
    const client = new MemoryBatonClient();
    client.setMode({ kind: 'network_error', message: 'down' });

    // Forge an event with a future schema_version.
    const event: BatonEvent = {
      event_id: randomUUID(),
      schema_version: CURRENT_BATON_SCHEMA_VERSION + 99,
      event_type: 'reeve.test.future',
      occurred_at: new Date().toISOString(),
      payload: { future: 'schema' },
    };

    // First sync emit fails (Baton down). Park.
    await emitToBaton(event, { client });
    expect(await countByStatus('in_flight')).toBeGreaterThanOrEqual(1);

    // Reconciler sees the row. Its check() reads schema_version,
    // doesn't recognize it, returns 'unknown'. Reconciler quarantines.
    client.setMode({ kind: 'ok' }); // even if Baton is up, we shouldn't emit
    const reports = await reconcileStaleOperations({
      olderThanMs: 0,
      limit: 50,
      reconcilerId: 'test-reconciler',
    });
    const r = reports.find((x) => x.opId === event.event_id);
    expect(r?.verdict).toBe('quarantined');
    expect(r?.probeOutcome).toBe('unknown');
    // Critically: the event was NEVER emitted.
    expect(client.emittedEvents()).toHaveLength(0);
  });
});

describe('emitToBaton — duplicate handling', () => {
  it('Baton dedupe (duplicate=true) is treated as success on retry', async () => {
    const client = new MemoryBatonClient();
    const event = buildEvent();

    // First emit — Baton has it.
    await emitToBaton(event, { client });
    expect(client.emittedEvents()).toHaveLength(1);

    // Second emit with same event_id — Baton returns duplicate=true.
    // From the caller's perspective: success, no manifest row.
    const before = await countByStatus('in_flight');
    await emitToBaton(event, { client });
    const after = await countByStatus('in_flight');
    expect(after).toBe(before);

    // Memory client should still report only one event (it dedupes
    // internally on event_id, matching Baton's contract).
    expect(client.emittedEvents()).toHaveLength(1);
  });
});
