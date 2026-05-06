// Slice 6.5 — sub-threshold trace sampling.
//
// The shape: a request boundary decides "is this 1%?" and either runs
// fn() unwrapped or installs an AsyncLocalStorage trace buffer. Aegis
// (and any other instrumented caller) calls recordTraceEntry on every
// op; entries land in the buffer if a sampled context is active, else
// no-op.
//
// Discipline:
//   - withTrace is the ONLY way to start a trace; nested withTrace
//     reuses the existing buffer (doesn't double-sample within a request)
//   - recordTraceEntry MUST be a synchronous, allocation-cheap op (it's
//     on the hot path even when not sampled)
//   - The flush is async + best-effort; failure to persist a trace
//     does not propagate to the caller
//
// V1 default sample rate: 1%. Override via env var TRACE_SAMPLE_RATE.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { insertSampledTrace } from '../persistence/trace-samples.js';
import type { TraceEntry } from './types.js';

type TraceBuffer = {
  readonly startedAt: Date;
  readonly entries: TraceEntry[];
  readonly correlationId?: string;
  readonly tenantId?: TenantId;
};

const traceContext = new AsyncLocalStorage<TraceBuffer>();

const DEFAULT_SAMPLE_RATE = 0.01;

function getSampleRate(): number {
  const raw = process.env.TRACE_SAMPLE_RATE;
  if (!raw) return DEFAULT_SAMPLE_RATE;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0 && n <= 1) return n;
  return DEFAULT_SAMPLE_RATE;
}

export type WithTraceOptions = {
  readonly op: string;
  readonly tenantId?: TenantId;
  readonly correlationId?: string;
  // Override the random sample decision. 1.0 = always sample; 0.0 = never.
  // Used by tests; production callers omit this.
  readonly forceSample?: boolean;
  readonly sampleRate?: number;
};

export async function withTrace<T>(opts: WithTraceOptions, fn: () => Promise<T>): Promise<T> {
  // If a trace is already active (nested call), reuse it. Don't double-sample.
  if (traceContext.getStore()) {
    return fn();
  }

  const rate = opts.sampleRate ?? getSampleRate();
  const sampled = opts.forceSample ?? Math.random() < rate;
  if (!sampled) {
    return fn();
  }

  const buffer: TraceBuffer = {
    startedAt: new Date(),
    entries: [],
    ...(opts.correlationId !== undefined ? { correlationId: opts.correlationId } : {}),
    ...(opts.tenantId !== undefined ? { tenantId: opts.tenantId } : {}),
  };
  const t0 = performance.now();

  let outcome = 'ok';
  try {
    const result = await traceContext.run(buffer, fn);
    return result;
  } catch (err) {
    outcome = 'error';
    throw err;
  } finally {
    const elapsedMs = performance.now() - t0;
    // Best-effort persist; never throw out of finally.
    try {
      await insertSampledTrace({
        ...(buffer.tenantId !== undefined ? { tenantId: buffer.tenantId } : {}),
        op: opts.op,
        ...(buffer.correlationId !== undefined ? { correlationId: buffer.correlationId } : {}),
        outcome,
        elapsedMs,
        entries: buffer.entries,
        startedAt: buffer.startedAt,
      });
    } catch (persistErr) {
      logger.error(
        {
          op: opts.op,
          error: persistErr instanceof Error ? persistErr.message : String(persistErr),
        },
        'tracing.persist_failed',
      );
    }
  }
}

// Append an entry if a sampled trace is active. No-op otherwise.
// Synchronous, allocation-cheap.
export function recordTraceEntry(entry: TraceEntry): void {
  const buffer = traceContext.getStore();
  if (!buffer) return;
  buffer.entries.push(entry);
}

// Test-only: read the active buffer (for assertions in same-process tests).
export function __test_getActiveBufferEntries(): readonly TraceEntry[] | undefined {
  return traceContext.getStore()?.entries;
}
