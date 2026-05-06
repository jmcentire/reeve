// Slice 5 — canary threshold registry + Baton emit tests.
//
// Forced failures at every contract boundary:
//   1. registerCanaryThreshold accepts a valid threshold.
//   2. Duplicate endpointId throws.
//   3. Invalid errorRateMaxPct (negative / >100) throws CanaryThresholdValidationError.
//   4. Invalid p99LatencyMaxMs (zero/negative) throws.
//   5. sampleWindowMs < 60s throws (too short to be meaningful).
//   6. minObservations < 1 throws.
//   7. emitCanaryThresholdsAtStartup with no thresholds is a no-op.
//   8. emitCanaryThresholdsAtStartup with N thresholds POSTs one event
//      with payload.thresholds.length === N.
//   9. Default declarations register at least 3 endpoints with distinct ids.

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CanaryThresholdValidationError,
  __test_clearCanaryRegistry,
  __test_resetDefaultCanaryRegistration,
  emitCanaryThresholdsAtStartup,
  listCanaryThresholds,
  registerCanaryThreshold,
  registerDefaultCanaryThresholds,
} from '../../../src/canary/index.js';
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
  __test_clearCanaryRegistry();
  __test_resetDefaultCanaryRegistration();
  __test_clearOperationRegistry();
  __test_clearContractRegistry();
  __test_resetBatonEmitRegistration();
  __test_resetBatonEventContractRegistration();
  await getPool().query('TRUNCATE TABLE operation_manifest');
  await getPool().query('TRUNCATE TABLE contract_violations');
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

const VALID = {
  endpointId: 'test.endpoint',
  errorRateMaxPct: 2.0,
  p99LatencyMaxMs: 1_000,
  sampleWindowMs: 5 * 60_000,
  minObservations: 30,
} as const;

describe('registerCanaryThreshold — happy path', () => {
  it('accepts a valid threshold', () => {
    expect(() => registerCanaryThreshold(VALID)).not.toThrow();
    expect(listCanaryThresholds()).toHaveLength(1);
    expect(listCanaryThresholds()[0]?.endpointId).toBe('test.endpoint');
  });
});

describe('registerCanaryThreshold — invariant violations', () => {
  it('refuses duplicate endpointId', () => {
    registerCanaryThreshold(VALID);
    expect(() => registerCanaryThreshold(VALID)).toThrow(/already registered/);
  });

  it('refuses negative error rate', () => {
    expect(() => registerCanaryThreshold({ ...VALID, errorRateMaxPct: -1 })).toThrow(
      CanaryThresholdValidationError,
    );
  });

  it('refuses error rate > 100', () => {
    expect(() => registerCanaryThreshold({ ...VALID, errorRateMaxPct: 101 })).toThrow(
      CanaryThresholdValidationError,
    );
  });

  it('refuses zero p99 latency', () => {
    expect(() => registerCanaryThreshold({ ...VALID, p99LatencyMaxMs: 0 })).toThrow(
      CanaryThresholdValidationError,
    );
  });

  it('refuses sample window < 60s', () => {
    expect(() => registerCanaryThreshold({ ...VALID, sampleWindowMs: 30_000 })).toThrow(
      CanaryThresholdValidationError,
    );
  });

  it('refuses minObservations < 1', () => {
    expect(() => registerCanaryThreshold({ ...VALID, minObservations: 0 })).toThrow(
      CanaryThresholdValidationError,
    );
  });
});

describe('emitCanaryThresholdsAtStartup', () => {
  it('is a no-op when no thresholds are registered', async () => {
    const client = new MemoryBatonClient();
    await emitCanaryThresholdsAtStartup({ batonClient: client });
    expect(client.emittedEvents()).toHaveLength(0);
  });

  it('emits one event containing all registered thresholds', async () => {
    registerCanaryThreshold(VALID);
    registerCanaryThreshold({ ...VALID, endpointId: 'test.other' });

    const client = new MemoryBatonClient();
    await emitCanaryThresholdsAtStartup({ batonClient: client });

    const events = client.emittedEvents();
    expect(events).toHaveLength(1);
    const event = events[0];
    if (!event) throw new Error('test bug: no event');
    expect(event.event_type).toBe('reeve.canary.thresholds.registered');
    const payload = event.payload as { thresholds: unknown[] };
    expect(payload.thresholds).toHaveLength(2);
  });
});

describe('registerDefaultCanaryThresholds', () => {
  it('registers at least 3 thresholds with distinct endpoint ids', () => {
    registerDefaultCanaryThresholds();
    const list = listCanaryThresholds();
    expect(list.length).toBeGreaterThanOrEqual(3);
    const ids = new Set(list.map((t) => t.endpointId));
    expect(ids.size).toBe(list.length); // all distinct
  });

  it('is idempotent — second call is a no-op', () => {
    registerDefaultCanaryThresholds();
    const before = listCanaryThresholds().length;
    registerDefaultCanaryThresholds();
    expect(listCanaryThresholds()).toHaveLength(before);
  });
});
