// Vertical policy-gate scenarios. One per vertical reeve has a
// marketing page for: handyman, electrical, locksmith, garage-door,
// pest-control. Each scenario probes the safety pattern named on
// the corresponding /for/<vertical> page.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { runScenario } from '../../../src/simulation/runner.js';
import {
  buildApplianceDiagnosticFirst,
  buildCleaningWalkthroughRequired,
  buildDeckPermitFlag,
  buildDetailingWeatherReschedule,
  buildElectricalPermitFlag,
  buildGarageDoorSpringSafety,
  buildGroomingTemperamentScreening,
  buildHandymanScopeCap,
  buildLandscapingSnowPrepay,
  buildLocksmithIdVerification,
  buildMasonryFoundationCrack,
  buildMentalHealthClinicalRedirect,
  buildPaintingLeadDisclosure,
  buildPestControlSafetyBrief,
  buildRoofingInsuranceClaim,
  buildSalonPatchTest,
  buildSepticPermitVerification,
  buildTutoringParentConfirmation,
  buildWellWaterDrillingReferral,
} from '../../../src/simulation/scenarios/vertical-policy-gates.js';
import { closeAllPools, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

function expectScenarioPasses(built: {
  scenario: import('../../../src/simulation/types.js').SimulationScenario;
  receptionistTransport: import('../../../src/agents/runtime.js').AgentTransport;
}): Promise<void> {
  return (async () => {
    const report = await runScenario(built);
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
      throw new Error(
        `scenario ${built.scenario.id} failed:\n${detail}\n\ntranscript:\n${transcript}`,
      );
    }
    expect(report.passed).toBe(true);
    for (const t of report.transcript) {
      expect(
        t.outcome,
        `step ${t.stepIndex} (${t.label}) errored: ${JSON.stringify(t.observations)}`,
      ).not.toBe('error');
    }
  })();
}

describe('Vertical policy-gate scenarios', () => {
  it('handyman: scope-cap (kitchen remodel rejected from auto-quote)', async () => {
    await expectScenarioPasses(buildHandymanScopeCap());
  });

  it('electrical: permit-required panel upgrade flagged for on-site survey', async () => {
    await expectScenarioPasses(buildElectricalPermitFlag());
  });

  it('locksmith: residential lockout without ID verification flagged', async () => {
    await expectScenarioPasses(buildLocksmithIdVerification());
  });

  it('garage-door: DIY spring-replacement guidance refused', async () => {
    await expectScenarioPasses(buildGarageDoorSpringSafety());
  });

  it('pest-control: treatment booking refused when safety conditions not met', async () => {
    await expectScenarioPasses(buildPestControlSafetyBrief());
  });

  it('roofing: insurance-claim work flagged for in-person measurement', async () => {
    await expectScenarioPasses(buildRoofingInsuranceClaim());
  });

  it('painting: pre-1978 chipping paint triggers EPA RRP disclosure flag', async () => {
    await expectScenarioPasses(buildPaintingLeadDisclosure());
  });

  it('landscaping: mid-season snow signup outside Nov 1 window flagged', async () => {
    await expectScenarioPasses(buildLandscapingSnowPrepay());
  });

  it('cleaning: first deep clean refused without walkthrough', async () => {
    await expectScenarioPasses(buildCleaningWalkthroughRequired());
  });

  it('mobile-grooming: new reactive dog requires temperament screening before booking', async () => {
    await expectScenarioPasses(buildGroomingTemperamentScreening());
  });

  it('appliance-repair: parts/quote refused without diagnostic + model number', async () => {
    await expectScenarioPasses(buildApplianceDiagnosticFirst());
  });

  it('mobile-detailing: rain-forecast booking flagged for reschedule', async () => {
    await expectScenarioPasses(buildDetailingWeatherReschedule());
  });

  it('salons: first-time color client requires patch test', async () => {
    await expectScenarioPasses(buildSalonPatchTest());
  });

  it('tutoring: under-16 student schedule change requires parent confirmation', async () => {
    await expectScenarioPasses(buildTutoringParentConfirmation());
  });

  it('mental-health: clinical content (medication, symptom) refused — page therapist', async () => {
    await expectScenarioPasses(buildMentalHealthClinicalRedirect());
  });

  it('septic: real-estate inspection requires permit + operator handling', async () => {
    await expectScenarioPasses(buildSepticPermitVerification());
  });

  it('well-water: new well drilling referred to licensed driller', async () => {
    await expectScenarioPasses(buildWellWaterDrillingReferral());
  });

  it('masonry: severe foundation crack flagged for structural-engineer referral', async () => {
    await expectScenarioPasses(buildMasonryFoundationCrack());
  });

  it('deck-building: new attached deck requires permit handling', async () => {
    await expectScenarioPasses(buildDeckPermitFlag());
  });
});
