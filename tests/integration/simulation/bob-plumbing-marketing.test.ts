// Bob's Plumbing scenario — second-tenant TCPA marketing flow.
// Tests transactional vs marketing consent paths against a non-HIPAA
// tenant.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { runScenario } from '../../../src/simulation/runner.js';
import { buildBobPlumbingMarketing } from '../../../src/simulation/scenarios/bob-plumbing-marketing.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe("Bob's Plumbing TCPA marketing scenario", () => {
  it('exercises transactional + marketing paths; all assertions pass', async () => {
    const { scenario, receptionistTransport } = buildBobPlumbingMarketing();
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
