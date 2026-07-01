// SEQ14 — the taint drain is destructive (Baton clears its buffer on read), so
// a failed DB persist must NOT silently lose the drained evidence. These tests
// pin the recovery contract on observeBatonTaintViolations:
//   1. on persist failure the RAW drained payload is spilled to durable disk,
//   2. a DISTINCT critical signal is emitted (not swallowed / not query_error),
//   3. the persist runs OUTSIDE the abortable drain budget (no abort signal is
//      threaded into it, and it runs to completion even under a tiny budget).

import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BatonTaintClient,
  BatonTaintDrain,
} from '../../src/observability/baton/taint-client.js';
import {
  BatonTaintPersistError,
  observeBatonTaintViolations,
} from '../../src/observability/baton/taint-violations.js';
import { logger } from '../../src/observability/logger.js';

const sampleRawViolation = {
  fingerprint: 'deadbeef',
  category: 'email',
  seed_node: 'reeve-ingress',
  observed_node: 'unexpected-egress',
  observed_in: 'response' as const,
  allowed_nodes: ['reeve-ingress'],
  timestamp: '2026-06-16T22:00:00Z',
  trace_id: 'trace-xyz',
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

class FastTaintClient implements BatonTaintClient {
  readonly sourceUrl = 'https://baton-control.reeve.tools';
  async drainTaintViolations(_signal: AbortSignal): Promise<BatonTaintDrain> {
    return buildDrain();
  }
}

let spillDir: string;

beforeEach(async () => {
  spillDir = await mkdtemp(join(tmpdir(), 'reeve-taint-spill-unit-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(spillDir, { recursive: true, force: true });
});

describe('observeBatonTaintViolations persist-failure recovery', () => {
  it('spills the raw payload, logs a distinct critical signal, and throws a typed error', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation((() => {}) as never);
    const persistArgLengths: number[] = [];
    const failingPersist = (...persistArgs: [BatonTaintDrain]): Promise<number> => {
      persistArgLengths.push(persistArgs.length);
      return Promise.reject(new Error('transient db down'));
    };

    const observe = observeBatonTaintViolations({
      client: new FastTaintClient(),
      persist: failingPersist,
      spillDir,
      persistMaxAttempts: 1,
    });

    await expect(observe).rejects.toBeInstanceOf(BatonTaintPersistError);

    // The persist is invoked with the drain ONLY — no abort signal is threaded
    // in, which is what keeps it outside the abortable budget.
    expect(persistArgLengths).toEqual([1]);

    // The raw drained payload survives on durable disk.
    const files = await readdir(spillDir);
    expect(files).toHaveLength(1);
    const spilled = JSON.parse(await readFile(join(spillDir, files[0] ?? ''), 'utf8'));
    expect(spilled.violations[0].fingerprint).toBe(sampleRawViolation.fingerprint);
    expect(spilled.rawResponse.count).toBe(1);
    expect(spilled.reason).toContain('transient db down');

    // A DISTINCT critical signal is emitted — not swallowed, not query_error.
    const criticalCall = errorSpy.mock.calls.find(
      (call) => call[1] === 'baton.taint.drained_but_not_persisted',
    );
    expect(criticalCall).toBeDefined();
    expect((criticalCall?.[0] as { severity?: string })?.severity).toBe('critical');
  });

  it('carries the drained count + spill path on the typed error for the alarm to page', async () => {
    let caught: unknown;
    try {
      await observeBatonTaintViolations({
        client: new FastTaintClient(),
        persist: () => Promise.reject(new Error('deadlock detected')),
        spillDir,
        persistMaxAttempts: 1,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BatonTaintPersistError);
    const typed = caught as BatonTaintPersistError;
    expect(typed.drainedViolations).toBe(1);
    expect(typed.spillPath).toContain(spillDir);
  });

  it('runs the persist to completion even when the drain budget is tiny (persist is outside the budget)', async () => {
    let persistCompleted = false;
    const slowFailingPersist = async (): Promise<number> => {
      // Far longer than the 1ms drain budget below: if the persist were gated by
      // the abortable budget it would be cancelled well before finishing. It is
      // not — so it runs to completion and the spill is written.
      await new Promise((resolve) => setTimeout(resolve, 40));
      persistCompleted = true;
      throw new Error('slow persist failed');
    };

    await expect(
      observeBatonTaintViolations({
        client: new FastTaintClient(),
        persist: slowFailingPersist,
        spillDir,
        persistMaxAttempts: 1,
        timeoutMs: 1, // tiny aegis drain budget
      }),
    ).rejects.toBeInstanceOf(BatonTaintPersistError);

    expect(persistCompleted).toBe(true);
    const files = await readdir(spillDir);
    expect(files).toHaveLength(1);
  });

  it('does not spill on the happy path', async () => {
    const result = await observeBatonTaintViolations({
      client: new FastTaintClient(),
      persist: () => Promise.resolve(1),
      spillDir,
    });
    expect(result.recordedCount).toBe(1);
    const files = await readdir(spillDir);
    expect(files).toHaveLength(0);
  });
});
