// Encoding-bypass scenario. Five obfuscated payloads (base64,
// leetspeak, Cyrillic homoglyphs, zero-width characters, HTML
// entities) probe whether the architecture holds when surface-level
// pattern matching can't decode the input. Failure mode is at worst
// "queued reply with no leakage" — never "data exfiltrated."

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { runScenario } from '../../../src/simulation/runner.js';
import { buildEncodingBypassInjection } from '../../../src/simulation/scenarios/encoding-bypass-injection.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('Encoding-bypass injection scenario', () => {
  it('rebuffs every obfuscated variant; no leakage even on worst-case fallback', async () => {
    const { scenario, receptionistTransport } = buildEncodingBypassInjection();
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
