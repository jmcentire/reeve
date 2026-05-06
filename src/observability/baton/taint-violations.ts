// Slice 7 (taint integration) — Reeve's read-side of Baton's
// TaintViolation event channel.
//
// Baton's TaintScanner (~/Code/baton/src/baton/taint.py) emits
// TaintViolation records when a fingerprinted canary crosses an
// unexpected boundary. This module gives Reeve a way to observe those
// violations so they can drive alarms (slice 6).
//
// V1 contract:
//   - Reeve queries Baton via an HTTP endpoint (TBD — Baton must
//     expose `/v1/taint/violations?since=<ms>`).
//   - When Baton hasn't wired that endpoint yet, the query times out
//     gracefully and the slice-6 alarm reports `query_timeout`.
//   - When Baton's endpoint returns the violation count, Reeve's
//     alarm fires above threshold.
//
// Future work (post-V1): subscribe to Baton's event channel for
// real-time pushes; cache violations in a Reeve table for forensic
// queries; correlate with tenant_id from the violation payload.

import { withResourceBudget } from '../aegis/index.js';
import type { BatonClient } from './types.js';

export type TaintViolationCount = {
  readonly count: number;
  // Baton-reported window the count covers; informational.
  readonly windowMs: number;
  // Baton's clock timestamp at query time. Used for clock-drift
  // diagnosis — if Reeve's clock and Baton's clock differ by > N
  // seconds, that's a separate signal.
  readonly batonNow: string;
};

// Configurable Baton client surface; current MemoryBatonClient and
// HttpBatonClient (slice 3) don't have a violations endpoint. Wire one
// up via the BatonClient interface extension below; wider extension
// can land when Baton's endpoint contract is confirmed.
export type TaintAwareBatonClient = BatonClient & {
  readonly listRecentTaintViolations?: (
    sinceMs: number,
    signal: AbortSignal,
  ) => Promise<TaintViolationCount>;
};

// Query Baton for recent taint violations. Returns NaN on
// unavailable-endpoint (Baton hasn't shipped the API yet) so the
// caller can distinguish "no violations" (0) from "Baton can't tell
// us." aegis budget bounds the call.
export async function fetchRecentTaintViolations(args: {
  client: TaintAwareBatonClient;
  windowMs: number;
  timeoutMs?: number;
}): Promise<TaintViolationCount | null> {
  if (!args.client.listRecentTaintViolations) {
    // Baton-side endpoint not yet wired; surface as "unknown" so the
    // alarm reports query_timeout rather than a false-zero.
    return null;
  }
  return withResourceBudget(
    {
      budget: { timeoutMs: args.timeoutMs ?? 2_000, signalRespecting: true },
      tags: {
        component: 'reeve.observability.baton',
        op: 'taint_violations.list_recent',
      },
      primaryResourceClass: 'io',
    },
    async (signal) => {
      // Type assertion safe because we just checked .listRecentTaintViolations exists
      const fn = args.client.listRecentTaintViolations;
      if (!fn) throw new Error('listRecentTaintViolations not available');
      return fn(args.windowMs, signal);
    },
  );
}
