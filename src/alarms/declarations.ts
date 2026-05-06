// V1 alarm declarations:
//   - contract violations exhausted (covenant integration)
//   - component health unreachable (stack-health integration)
//   - taint violation observed (Baton TaintScanner integration)
//
// The taint alarm is inert until Baton ships the /v1/taint/violations
// endpoint. Reeve's TaintAwareBatonClient checks for the method; if
// missing, fetchRecentTaintViolations returns null and the alarm's
// query returns NaN. The predicate treats NaN as "no signal yet"
// (noop, not a false zero). The alarm springs to life the moment
// Baton wires the endpoint and Reeve's client implementation gains
// the listRecentTaintViolations method.

import {
  type TaintAwareBatonClient,
  fetchRecentTaintViolations,
} from '../observability/baton/taint-violations.js';
import { foldObservations } from '../observability/stack-health/aggregator.js';
import { countRecentViolations } from '../persistence/contract-violations.js';
import { readLatestObservations } from '../persistence/stack-health.js';
import { registerAlarm } from './registry.js';

let registered = false;
let taintAwareBatonClient: TaintAwareBatonClient | null = null;

// Set at server startup. The taint alarm reads from this on each query.
export function setAlarmTaintBatonClient(client: TaintAwareBatonClient | null): void {
  taintAwareBatonClient = client;
}

export function __test_resetTaintBatonClient(): void {
  taintAwareBatonClient = null;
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

  // Alarm: Baton's TaintScanner observed a fingerprint leak. Inert
  // until Baton ships /v1/taint/violations and the registered client
  // gains listRecentTaintViolations. Until then the query returns NaN
  // and predicate is false (noop).
  registerAlarm({
    id: 'stack.taint_violation_observed',
    description:
      "Baton's TaintScanner detected a fingerprint leak across a boundary it shouldn't (Reeve egress, cross-tenant, etc). Pages on any nonzero count.",
    query: async () => {
      if (!taintAwareBatonClient) {
        // Client not yet registered — alarm hasn't been wired by
        // server startup. Return NaN to no-op the predicate.
        return { value: Number.NaN, detail: 'taint-baton-client not registered' };
      }
      const result = await fetchRecentTaintViolations({
        client: taintAwareBatonClient,
        windowMs: 5 * 60_000,
      });
      if (!result) {
        // Baton hasn't shipped the endpoint yet.
        return { value: Number.NaN, detail: 'baton.listRecentTaintViolations not implemented' };
      }
      return {
        value: result.count,
        detail: `windowMs=${result.windowMs} batonNow=${result.batonNow}`,
      };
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
