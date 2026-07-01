// Reeve's durable observation path for Baton's destructive GET /taint control
// endpoint. The drain CLEARS Baton's in-memory buffer, so the drained evidence
// exists in exactly one place until it lands in Postgres. Two phases, split on
// purpose (SEQ14):
//
//   1. DRAIN under the aegis budget. The abort signal only ever reaches the
//      network read, so a slow Baton cannot hang the alarm cycle.
//   2. PERSIST outside the abortable budget. Baton's buffer is already cleared;
//      losing this write would destroy the only copy of the leak. The persist
//      runs under its OWN generous, NON-abortable timeout with a bounded retry,
//      and on failure spills the raw payload to durable disk and raises a
//      distinct typed error so the alarm PAGES on the lost leak instead of
//      reporting a generic query_error.

import { withResourceBudget } from '@stack/aegis';
import {
  recordBatonTaintDrain,
  spillBatonTaintDrain,
} from '../../persistence/baton-taint-violations.js';
import { logger } from '../logger.js';
import type { BatonTaintClient, BatonTaintDrain } from './taint-client.js';

export type TaintObservationResult = {
  readonly recordedCount: number;
  readonly drain: BatonTaintDrain;
};

// Raised when the destructive drain succeeded but the durable DB persist did
// not, after retries. The raw evidence has been spilled to disk (spillPath, or
// null when the spill itself failed) and the in-memory violation count is
// carried so the taint alarm can PAGE on the lost leak.
export class BatonTaintPersistError extends Error {
  readonly drain: BatonTaintDrain;
  readonly drainedViolations: number;
  readonly spillPath: string | null;

  constructor(args: { drain: BatonTaintDrain; spillPath: string | null; cause?: Error }) {
    const where = args.spillPath ? `(spilled to ${args.spillPath})` : '(spill ALSO failed)';
    super(
      `baton taint drain persisted-to-spill only: ${args.drain.violations.length} violation(s) ` +
        `drained but not written to the database ${where}`,
      args.cause ? { cause: args.cause } : undefined,
    );
    this.name = 'BatonTaintPersistError';
    this.drain = args.drain;
    this.drainedViolations = args.drain.violations.length;
    this.spillPath = args.spillPath;
  }
}

const DEFAULT_DRAIN_BUDGET_MS = 2_000;
// Generous, deliberately much larger than the drain budget: the drain already
// cleared Baton, so we bias hard toward getting the evidence persisted.
const DEFAULT_PERSIST_TIMEOUT_MS = 20_000;
const DEFAULT_PERSIST_MAX_ATTEMPTS = 3;
const DEFAULT_PERSIST_BACKOFF_MS = 200;

export async function observeBatonTaintViolations(args: {
  client: BatonTaintClient;
  timeoutMs?: number;
  // Overridable seams for tests; production callers pass only `client`.
  persist?: (drain: BatonTaintDrain) => Promise<number>;
  spill?: (drain: BatonTaintDrain, reason: string) => Promise<string>;
  spillDir?: string;
  persistTimeoutMs?: number;
  persistMaxAttempts?: number;
  persistBackoffMs?: number;
}): Promise<TaintObservationResult> {
  const persist = args.persist ?? recordBatonTaintDrain;
  const spill =
    args.spill ?? ((drain, reason) => spillBatonTaintDrain(drain, reason, args.spillDir));

  // Phase 1: the DESTRUCTIVE drain runs UNDER the aegis budget. The abort signal
  // is threaded ONLY into the network read.
  const drain = await withResourceBudget(
    {
      budget: { timeoutMs: args.timeoutMs ?? DEFAULT_DRAIN_BUDGET_MS, signalRespecting: true },
      tags: {
        component: 'reeve.observability.baton',
        op: 'taint_violations.drain',
      },
      primaryResourceClass: 'io',
    },
    (signal) => args.client.drainTaintViolations(signal),
  );

  // Phase 2: persist OUTSIDE the abortable budget. The aegis abort signal is
  // never threaded into the persist, so a 2s budget can never abort a mid-flight
  // transaction — the write runs under its own generous timeout with retry.
  try {
    const recordedCount = await persistWithRetry(drain, persist, {
      timeoutMs: args.persistTimeoutMs ?? DEFAULT_PERSIST_TIMEOUT_MS,
      maxAttempts: args.persistMaxAttempts ?? DEFAULT_PERSIST_MAX_ATTEMPTS,
      backoffMs: args.persistBackoffMs ?? DEFAULT_PERSIST_BACKOFF_MS,
    });
    return { recordedCount, drain };
  } catch (persistErr) {
    const reason = persistErr instanceof Error ? persistErr.message : String(persistErr);
    // Spill the raw payload to durable disk BEFORE propagating so the forensic
    // evidence survives even though the DB write did not.
    let spillPath: string | null = null;
    try {
      spillPath = await spill(drain, reason);
    } catch (spillErr) {
      logger.error(
        {
          event: 'baton_taint_spill_failed',
          source_url: drain.sourceUrl,
          drained_violations: drain.violations.length,
          persist_error: reason,
          spill_error: spillErr instanceof Error ? spillErr.message : String(spillErr),
        },
        'baton.taint.spill_failed',
      );
    }
    // DISTINCT critical signal: a drained-but-not-persisted leak is itself an
    // alert, not a generic query_error.
    logger.error(
      {
        event: 'baton_taint_drained_but_not_persisted',
        severity: 'critical',
        source_url: drain.sourceUrl,
        drained_violations: drain.violations.length,
        reported_count: drain.reportedCount,
        spill_path: spillPath,
        persist_error: reason,
      },
      'baton.taint.drained_but_not_persisted',
    );
    throw new BatonTaintPersistError({
      drain,
      spillPath,
      ...(persistErr instanceof Error ? { cause: persistErr } : {}),
    });
  }
}

async function persistWithRetry(
  drain: BatonTaintDrain,
  persist: (drain: BatonTaintDrain) => Promise<number>,
  cfg: { timeoutMs: number; maxAttempts: number; backoffMs: number },
): Promise<number> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt += 1) {
    try {
      return await withNonAbortableTimeout(persist(drain), cfg.timeoutMs);
    } catch (err) {
      lastErr = err;
      if (attempt < cfg.maxAttempts) await delay(cfg.backoffMs * attempt);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

// Bounds how long we WAIT for the persist without ever signalling it to abort:
// the underlying transaction runs to completion in the background even if we
// stop awaiting it (its pooled client releases in its own finally). This is the
// "non-abortable" guarantee — we never abort a mid-flight taint-evidence write.
function withNonAbortableTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`baton taint persist exceeded ${timeoutMs}ms`));
    }, timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
