// V1 alarm declarations. Sim's load-bearing two:
//   - contract violations exhausted (covenant integration)
//   - component health unreachable (stack-health integration)

import { foldObservations } from '../observability/stack-health/aggregator.js';
import { countRecentViolations } from '../persistence/contract-violations.js';
import { readLatestObservations } from '../persistence/stack-health.js';
import { registerAlarm } from './registry.js';

let registered = false;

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

  // Alarm: any critical component unreachable. Predicate: at least
  // one of (baton, sentinel, tessera, ledger) is unreachable in the
  // current StackState.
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

  registered = true;
}

export function __test_resetDefaultAlarms(): void {
  registered = false;
}
