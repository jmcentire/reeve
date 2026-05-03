// World-simulation harness end-to-end test. Runs the dr-reed-hipaa-basic
// scenario through the real production code paths (inbound SMS
// handler, receptionist agent, hypervisor, outbound shipper, HIPAA
// + TCPA components) and asserts every layer fired as designed.
//
// This is the highest-leverage integration test in the repo: every
// other test verifies a piece; this test verifies the whole
// architecture under realistic adversarial input.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { runScenario } from '../../../src/simulation/runner.js';
import { buildDrReedHipaaBasic } from '../../../src/simulation/scenarios/dr-reed-hipaa-basic.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('Dr. Reed HIPAA basic scenario', () => {
  it('runs through all 13 steps and every assertion passes', async () => {
    const { scenario, receptionistTransport } = buildDrReedHipaaBasic();
    const report = await runScenario({ scenario, receptionistTransport });

    // Surface the full assertion table on failure so the developer
    // sees which layer broke without grep-archaeology in the test
    // output.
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
    expect(report.transcript).toHaveLength(scenario.steps.length);
    // Every step ran without a runner-level error.
    for (const t of report.transcript) {
      expect(
        t.outcome,
        `step ${t.stepIndex} (${t.label}) failed: ${JSON.stringify(t.observations)}`,
      ).not.toBe('error');
    }
  });

  it('produces a deterministic report shape', async () => {
    const { scenario, receptionistTransport } = buildDrReedHipaaBasic();
    const report = await runScenario({ scenario, receptionistTransport });

    expect(report.scenarioId).toBe('dr-reed-hipaa-basic');
    expect(report.assertions).toHaveLength(scenario.assertions.length);
    for (const a of report.assertions) {
      expect(typeof a.description).toBe('string');
      expect(typeof a.detail).toBe('string');
      expect(typeof a.passed).toBe('boolean');
    }
  });
});
