import { __resetInMemoryStore } from '@stack/witness';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../../src/adapters/email/memory.js';
import {
  __test_clearAlarmRegistry,
  __test_resetAlarmPager,
  __test_resetDefaultAlarms,
  __test_resetTaintBatonClient,
  createEmailAlarmPager,
  registerDefaultAlarms,
  runAllAlarmsOnce,
  setAlarmPager,
  setAlarmTaintBatonClient,
} from '../../../src/alarms/index.js';
import type {
  BatonTaintClient,
  BatonTaintDrain,
} from '../../../src/observability/baton/taint-client.js';
import { observeBatonTaintViolations } from '../../../src/observability/baton/taint-violations.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { countRecentBatonTaintViolations } from '../../../src/persistence/baton-taint-violations.js';
import { getPool } from '../../../src/persistence/pool.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

const sampleRawViolation = {
  fingerprint: 'a1b2c3d4',
  category: 'email',
  seed_node: 'reeve-ingress',
  observed_node: 'unexpected-egress',
  observed_in: 'response' as const,
  allowed_nodes: ['reeve-ingress'],
  timestamp: '2026-06-16T22:00:00Z',
  trace_id: 'trace-123',
  severity: 'critical',
};

function buildDrain(): BatonTaintDrain {
  return {
    sourceUrl: 'https://baton-control.reeve.tools',
    reportedCount: 1,
    rawResponse: { count: 1, violations: [sampleRawViolation] },
    violations: [
      {
        fingerprint: sampleRawViolation.fingerprint,
        category: sampleRawViolation.category,
        seedNode: sampleRawViolation.seed_node,
        observedNode: sampleRawViolation.observed_node,
        observedIn: sampleRawViolation.observed_in,
        allowedNodes: sampleRawViolation.allowed_nodes,
        timestamp: sampleRawViolation.timestamp,
        traceId: sampleRawViolation.trace_id,
        severity: sampleRawViolation.severity,
        rawPayload: sampleRawViolation,
      },
    ],
  };
}

class StaticTaintClient implements BatonTaintClient {
  readonly sourceUrl = 'https://baton-control.reeve.tools';
  private remaining = true;

  async drainTaintViolations(_signal: AbortSignal): Promise<BatonTaintDrain> {
    if (this.remaining) {
      this.remaining = false;
      return buildDrain();
    }
    return {
      sourceUrl: this.sourceUrl,
      reportedCount: 0,
      rawResponse: { count: 0, violations: [] },
      violations: [],
    };
  }
}

beforeEach(async () => {
  __test_clearAlarmRegistry();
  __test_resetDefaultAlarms();
  __test_resetTaintBatonClient();
  __test_resetAlarmPager();
  __resetInMemoryStore();
  await getPool().query('TRUNCATE TABLE baton_taint_drains CASCADE');
  await getPool().query('TRUNCATE TABLE alarm_state');
  await getPool().query('TRUNCATE TABLE contract_violations');
  await getPool().query('TRUNCATE TABLE component_health');
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('Baton taint observation', () => {
  it('persists the drained evidence before counting the local window', async () => {
    const observation = await observeBatonTaintViolations({
      client: new StaticTaintClient(),
    });

    expect(observation.recordedCount).toBe(1);
    expect(await countRecentBatonTaintViolations(5 * 60_000)).toBe(1);

    const evidence = await getPool().query<{
      raw_response: { count: number };
      raw_payload: { fingerprint: string };
    }>(
      `SELECT d.raw_response, v.raw_payload
         FROM baton_taint_drains d
         JOIN baton_taint_violations v ON v.drain_id = d.id`,
    );
    expect(evidence.rows[0]?.raw_response.count).toBe(1);
    expect(evidence.rows[0]?.raw_payload.fingerprint).toBe(sampleRawViolation.fingerprint);
  });

  it('pages when the default taint alarm records a violation', async () => {
    const emailSender = new MemoryEmailSender();
    setAlarmPager(
      createEmailAlarmPager({
        emailSender,
        recipients: ['founder@reeve.tools'],
        senderAddress: 'Reeve <alerts@reeve.tools>',
        baseUrl: 'https://staging.reeve.tools',
      }),
    );
    setAlarmTaintBatonClient(new StaticTaintClient());
    registerDefaultAlarms();

    const reports = await runAllAlarmsOnce();
    const taint = reports.find((report) => report.alarmId === 'stack.taint_violation_observed');

    expect(taint?.outcome).toBe('fired');
    expect(emailSender.sent).toHaveLength(1);
    expect(emailSender.sent[0]?.subject).toContain('stack.taint_violation_observed');
  });
});
