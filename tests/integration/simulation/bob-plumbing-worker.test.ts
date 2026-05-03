// Worker persona scenario test. Asserts the worker_review_next_pending
// step kind dispatches correctly and that operator-policy logic
// applied per draft.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { runScenario } from '../../../src/simulation/runner.js';
import { buildBobPlumbingWorker } from '../../../src/simulation/scenarios/bob-plumbing-worker.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe("Bob's Plumbing Worker scenario", () => {
  it('Worker policy applies per draft; assertions pass', async () => {
    const { scenario, receptionistTransport } = buildBobPlumbingWorker();
    const report = await runScenario({ scenario, receptionistTransport });

    if (!report.passed) {
      const detail = report.assertions
        .map((a) => `${a.passed ? '✓' : '✗'} ${a.description} — ${a.detail}`)
        .join('\n');
      const transcript = report.transcript
        .map(
          (t) =>
            `  step ${t.stepIndex} [${t.personaId}] ${t.label}\n    → ${t.outcome} ${JSON.stringify(t.observations)}`,
        )
        .join('\n');
      throw new Error(`scenario failed:\n${detail}\n\ntranscript:\n${transcript}`);
    }

    expect(report.passed).toBe(true);
    for (const t of report.transcript) {
      expect(
        t.outcome,
        `step ${t.stepIndex} (${t.label}) errored: ${JSON.stringify(t.observations)}`,
      ).not.toBe('error');
    }
  });
});
