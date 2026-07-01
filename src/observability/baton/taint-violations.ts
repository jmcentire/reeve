// Reeve's durable observation path for Baton's destructive GET /taint
// control endpoint. Each drain is persisted before its count is used by an
// alarm, preserving the raw evidence and allowing local sliding-window reads.

import { withResourceBudget } from '@stack/aegis';
import { recordBatonTaintDrain } from '../../persistence/baton-taint-violations.js';
import type { BatonTaintClient, BatonTaintDrain } from './taint-client.js';

export type TaintObservationResult = {
  readonly recordedCount: number;
  readonly drain: BatonTaintDrain;
};

export async function observeBatonTaintViolations(args: {
  client: BatonTaintClient;
  timeoutMs?: number;
}): Promise<TaintObservationResult> {
  return withResourceBudget(
    {
      budget: { timeoutMs: args.timeoutMs ?? 2_000, signalRespecting: true },
      tags: {
        component: 'reeve.observability.baton',
        op: 'taint_violations.drain_and_record',
      },
      primaryResourceClass: 'io',
    },
    async (signal) => {
      const drain = await args.client.drainTaintViolations(signal);
      const recordedCount = await recordBatonTaintDrain(drain);
      return { recordedCount, drain };
    },
  );
}
