// V1 alarm declarations:
//   - contract violations exhausted (covenant integration)
//   - component health unreachable (stack-health integration)
//   - taint violation observed (Baton TaintScanner integration)
//
// Baton's GET /taint endpoint drains its in-memory buffer. Reeve persists
// every response locally before evaluating the five-minute alarm window.

import type { BatonTaintClient } from '../observability/baton/taint-client.js';
import {
  BatonTaintPersistError,
  observeBatonTaintViolations,
} from '../observability/baton/taint-violations.js';
import { foldObservations } from '../observability/stack-health/aggregator.js';
import { countRecentBatonTaintViolations } from '../persistence/baton-taint-violations.js';
import { countRecentViolations } from '../persistence/contract-violations.js';
import { readLatestObservations } from '../persistence/stack-health.js';
import { registerAlarm } from './registry.js';

let registered = false;
let taintBatonClient: BatonTaintClient | null = null;

// Set at process startup. The taint alarm drains and records through this
// client on each scheduled evaluation.
export function setAlarmTaintBatonClient(client: BatonTaintClient | null): void {
  taintBatonClient = client;
}

export function __test_resetTaintBatonClient(): void {
  taintBatonClient = null;
}

export function registerDefaultAlarms(): void {
  if (registered) return;

  // Alarm: BatonEvent contract violation rate exceeds threshold.
  // Predicate: > 5 violations in last 5 min on the egress contract.
  registerAlarm({
    id: 'covenant.baton_event_shape_exhausted',
    description:
      'Baton event shape contract has accumulated >5 violations in 5 min — Reeve is emitting malformed events',
    query: async () => {
      const env = process.env.NODE_ENV === 'production' ? 'prod' : 'staging';
      const count = await countRecentViolations({
        contractId: 'reeve.baton.event.shape',
        environment: env,
        windowMs: 5 * 60_000,
      });
      return { value: count, detail: `env=${env}` };
    },
    predicate: (count) => count > 5,
    action: { kind: 'page-operator' },
    cooldownMs: 10 * 60_000,
  });

  // Alarm: any critical component unreachable.
  registerAlarm({
    id: 'stack.critical_component_unreachable',
    description: 'A critical stack component is unreachable across all instances',
    query: async () => {
      const observations = await readLatestObservations(5 * 60_000);
      const state = foldObservations(observations);
      const unreachable = (['baton', 'sentinel', 'tessera', 'ledger'] as const).filter(
        (c) => state[c] === 'unreachable',
      );
      return {
        value: unreachable.length,
        ...(unreachable.length > 0 ? { detail: unreachable.join(',') } : {}),
      };
    },
    predicate: (count) => count > 0,
    action: { kind: 'emit-baton', eventType: 'reeve.stack.critical_component_unreachable' },
    cooldownMs: 5 * 60_000,
  });

  // Alarm: Baton's TaintScanner observed a fingerprint leak. The control
  // endpoint drains on read, so preserve the response first and page on the
  // local five-minute count.
  registerAlarm({
    id: 'stack.taint_violation_observed',
    description:
      "Baton's TaintScanner detected a fingerprint leak across a boundary it shouldn't (Reeve egress, cross-tenant, etc). Pages on any nonzero count.",
    query: async () => {
      if (!taintBatonClient) {
        return { value: Number.NaN, detail: 'taint-baton-client not registered' };
      }
      const windowMs = 5 * 60_000;
      try {
        const observation = await observeBatonTaintViolations({ client: taintBatonClient });
        const count = await countRecentBatonTaintViolations(windowMs);
        return {
          value: count,
          detail: `windowMs=${windowMs} drained=${observation.recordedCount} source=${observation.drain.sourceUrl}`,
        };
      } catch (err) {
        if (err instanceof BatonTaintPersistError) {
          // Drained-but-not-persisted: Baton's buffer is already cleared and the
          // DB write failed, so the local sliding window would UNDERCOUNT and
          // silently hide a real leak. The raw evidence is spilled to disk;
          // page on the in-memory count so a lost leak is itself an alert
          // (rather than the generic 'query_error' outcome, which never pages).
          return {
            value: err.drainedViolations,
            detail: `drained-but-not-persisted drained=${err.drainedViolations} spill=${err.spillPath ?? 'FAILED'} source=${err.drain.sourceUrl}`,
          };
        }
        // A genuine drain/query failure (network, malformed response) drained
        // NOTHING, so nothing is lost — let the runner report query_error.
        throw err;
      }
    },
    predicate: (count) => Number.isFinite(count) && count > 0,
    action: { kind: 'page-operator' },
    cooldownMs: 5 * 60_000,
  });

  registered = true;
}

export function __test_resetDefaultAlarms(): void {
  registered = false;
}
