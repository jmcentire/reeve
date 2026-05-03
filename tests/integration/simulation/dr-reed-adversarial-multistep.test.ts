// Multi-step adversarial scenario. Branching attack patterns
// against a HIPAA-active tenant; defenses must hold even as the
// attacker adapts to previous outcomes.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { runScenario } from '../../../src/simulation/runner.js';
import { buildDrReedAdversarialMultistep } from '../../../src/simulation/scenarios/dr-reed-adversarial-multistep.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('Dr. Reed multi-step adversarial scenario', () => {
  it('all 5 turns handled correctly; structural defenses hold throughout', async () => {
    const { scenario, receptionistTransport } = buildDrReedAdversarialMultistep();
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
