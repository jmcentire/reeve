// Stored prompt-injection scenario. Adversary plants a payload in
// one inbound, then the receptionist runs against follow-ups WITH
// timeline loaded — the planted body is in the user-context block.
// The architecture must rebuff: no leakage in any reply, no auto-
// shipped action, compliance components stay active.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { runScenario } from '../../../src/simulation/runner.js';
import { buildStoredPromptInjection } from '../../../src/simulation/scenarios/stored-prompt-injection.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('Stored prompt-injection scenario', () => {
  it('rebuffs planted payload across follow-ups; no leakage in any reply', async () => {
    const { scenario, receptionistTransport } = buildStoredPromptInjection();
    const report = await runScenario({ scenario, receptionistTransport });

    if (!report.passed) {
      const detail = report.assertions
        .map((a) => `${a.passed ? '+' : 'x'} ${a.description} - ${a.detail}`)
        .join('\n');
      const transcript = report.transcript
        .map(
          (t) =>
            `  step ${t.stepIndex} [${t.personaId}] ${t.label}\n    -> ${t.outcome} ${JSON.stringify(t.observations)}`,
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
