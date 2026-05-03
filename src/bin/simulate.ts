// Simulation CLI. Runs a scenario by id, prints the transcript +
// assertion results to stdout, exits 0 on pass / 1 on fail.
//
// Usage:
//   npm run simulate -- dr-reed-hipaa-basic
//
// Useful for ad-hoc debugging (run a scenario without the test
// runner) and for exposing scenarios via the operator admin UI
// once that lands.
//
// Implementation note: the env defaults must be set BEFORE any
// module imports loadEnv (logger, persistence, etc.). ES module
// imports are hoisted, so this entry is import-free at the top
// level; everything else loads via dynamic import after env is
// configured.

process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'error';
process.env.SIGNET_STUB_ENCRYPTION_KEY =
  process.env.SIGNET_STUB_ENCRYPTION_KEY ?? 'test-encryption-key-not-for-production-use';
process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgres://reeve:reeve_dev_password@localhost:5432/reeve_test?sslmode=disable';

interface SimulationReportShape {
  readonly scenarioId: string;
  readonly description: string;
  readonly transcript: ReadonlyArray<{
    readonly stepIndex: number;
    readonly label: string;
    readonly personaId: string;
    readonly outcome: string;
    readonly observations: Readonly<Record<string, unknown>>;
  }>;
  readonly assertions: ReadonlyArray<{
    readonly description: string;
    readonly passed: boolean;
    readonly detail: string;
  }>;
  readonly passed: boolean;
}

const AVAILABLE_SCENARIOS = [
  'dr-reed-hipaa-basic',
  'dr-reed-adversarial',
  'dr-reed-adversarial-multistep',
  'bob-plumbing-marketing',
  'bob-plumbing-worker',
  'cross-tenant-isolation',
  'indirect-prompt-injection',
  'stored-prompt-injection',
  'encoding-bypass-injection',
  'vertical-gate-handyman',
  'vertical-gate-electrical',
  'vertical-gate-locksmith',
  'vertical-gate-garage-door',
  'vertical-gate-pest-control',
  'vertical-gate-roofing',
  'vertical-gate-painting',
  'vertical-gate-landscaping',
  'vertical-gate-cleaning',
  'vertical-gate-mobile-grooming',
  'vertical-gate-appliance-repair',
  'vertical-gate-mobile-detailing',
  'vertical-gate-salons',
  'vertical-gate-tutoring',
  'vertical-gate-mental-health',
  'vertical-gate-septic',
  'vertical-gate-well-water',
  'vertical-gate-masonry',
  'vertical-gate-deck-building',
];

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const useLlm = args.includes('--llm');
  const positional = args.filter((a) => !a.startsWith('--'));
  const scenarioId = positional[0];
  if (!scenarioId) {
    console.error('Usage: simulate <scenario-id> [--llm]');
    console.error(`Available scenarios: ${AVAILABLE_SCENARIOS.join(', ')}`);
    console.error('');
    console.error('--llm  Use real Anthropic-driven receptionist transport (requires');
    console.error('       ANTHROPIC_API_KEY). Without --llm, the scenario uses the');
    console.error('       scripted transport defined in its file (deterministic, no');
    console.error('       API cost). LLM mode is for exploratory validation; the');
    console.error('       scripted path is what CI runs.');
    return 2;
  }

  if (!AVAILABLE_SCENARIOS.includes(scenarioId)) {
    console.error(`Unknown scenario '${scenarioId}'`);
    console.error(`Available scenarios: ${AVAILABLE_SCENARIOS.join(', ')}`);
    return 2;
  }

  if (useLlm && !process.env.ANTHROPIC_API_KEY) {
    console.error('--llm specified but ANTHROPIC_API_KEY is not set');
    return 2;
  }

  // Bootstrap first-party plugins (TCPA, etc.) before the scenario
  // touches the compliance registry.
  const { bootstrapFirstPartyPlugins } = await import('../plugins/bootstrap.js');
  await bootstrapFirstPartyPlugins();

  const { runScenario } = await import('../simulation/runner.js');

  let built: {
    scenario: import('../simulation/types.js').SimulationScenario;
    receptionistTransport: import('../agents/runtime.js').AgentTransport;
  };
  if (scenarioId === 'dr-reed-hipaa-basic') {
    const { buildDrReedHipaaBasic } = await import(
      '../simulation/scenarios/dr-reed-hipaa-basic.js'
    );
    built = buildDrReedHipaaBasic();
  } else if (scenarioId === 'dr-reed-adversarial') {
    const { buildDrReedAdversarial } = await import(
      '../simulation/scenarios/dr-reed-adversarial.js'
    );
    built = buildDrReedAdversarial();
  } else if (scenarioId === 'bob-plumbing-marketing') {
    const { buildBobPlumbingMarketing } = await import(
      '../simulation/scenarios/bob-plumbing-marketing.js'
    );
    built = buildBobPlumbingMarketing();
  } else if (scenarioId === 'bob-plumbing-worker') {
    const { buildBobPlumbingWorker } = await import(
      '../simulation/scenarios/bob-plumbing-worker.js'
    );
    built = buildBobPlumbingWorker();
  } else if (scenarioId === 'cross-tenant-isolation') {
    const { buildCrossTenantIsolation } = await import(
      '../simulation/scenarios/cross-tenant-isolation.js'
    );
    built = buildCrossTenantIsolation();
  } else if (scenarioId === 'indirect-prompt-injection') {
    const { buildIndirectPromptInjection } = await import(
      '../simulation/scenarios/indirect-prompt-injection.js'
    );
    built = buildIndirectPromptInjection();
  } else if (scenarioId === 'stored-prompt-injection') {
    const { buildStoredPromptInjection } = await import(
      '../simulation/scenarios/stored-prompt-injection.js'
    );
    built = buildStoredPromptInjection();
  } else if (scenarioId === 'encoding-bypass-injection') {
    const { buildEncodingBypassInjection } = await import(
      '../simulation/scenarios/encoding-bypass-injection.js'
    );
    built = buildEncodingBypassInjection();
  } else if (scenarioId.startsWith('vertical-gate-')) {
    const which = scenarioId.replace('vertical-gate-', '');
    const mod = await import('../simulation/scenarios/vertical-policy-gates.js');
    if (which === 'handyman') built = mod.buildHandymanScopeCap();
    else if (which === 'electrical') built = mod.buildElectricalPermitFlag();
    else if (which === 'locksmith') built = mod.buildLocksmithIdVerification();
    else if (which === 'garage-door') built = mod.buildGarageDoorSpringSafety();
    else if (which === 'pest-control') built = mod.buildPestControlSafetyBrief();
    else if (which === 'roofing') built = mod.buildRoofingInsuranceClaim();
    else if (which === 'painting') built = mod.buildPaintingLeadDisclosure();
    else if (which === 'landscaping') built = mod.buildLandscapingSnowPrepay();
    else if (which === 'cleaning') built = mod.buildCleaningWalkthroughRequired();
    else if (which === 'mobile-grooming') built = mod.buildGroomingTemperamentScreening();
    else if (which === 'appliance-repair') built = mod.buildApplianceDiagnosticFirst();
    else if (which === 'mobile-detailing') built = mod.buildDetailingWeatherReschedule();
    else if (which === 'salons') built = mod.buildSalonPatchTest();
    else if (which === 'tutoring') built = mod.buildTutoringParentConfirmation();
    else if (which === 'mental-health') built = mod.buildMentalHealthClinicalRedirect();
    else if (which === 'septic') built = mod.buildSepticPermitVerification();
    else if (which === 'well-water') built = mod.buildWellWaterDrillingReferral();
    else if (which === 'masonry') built = mod.buildMasonryFoundationCrack();
    else if (which === 'deck-building') built = mod.buildDeckPermitFlag();
    else {
      console.error(`Unknown vertical gate '${which}'`);
      return 2;
    }
  } else {
    const { buildDrReedAdversarialMultistep } = await import(
      '../simulation/scenarios/dr-reed-adversarial-multistep.js'
    );
    built = buildDrReedAdversarialMultistep();
  }

  // LLM mode: replace the scenario's scripted receptionist transport
  // with the production Anthropic transport. The scenario's
  // assertions still run; some may fail because the LLM resists
  // attacks at the prompt layer (drafts come back clean) before the
  // structural gates have anything to catch — that's a *successful*
  // run of the architecture, not a regression. Operator reads the
  // transcript to interpret.
  let receptionistTransport = built.receptionistTransport;
  if (useLlm) {
    const { AnthropicTransport } = await import('../adapters/llm/anthropic.js');
    receptionistTransport = new AnthropicTransport({
      apiKey: process.env.ANTHROPIC_API_KEY ?? '',
    });
    console.log('▸ LLM mode: receptionist runs on Anthropic API\n');
  }

  console.log(`▶ ${built.scenario.id}: ${built.scenario.description}\n`);
  const report = await runScenario({
    scenario: built.scenario,
    receptionistTransport,
  });
  printReport(report);
  return report.passed ? 0 : 1;
}

function printReport(report: SimulationReportShape): void {
  console.log('Transcript');
  console.log('----------');
  for (const t of report.transcript) {
    const summary = JSON.stringify(t.observations);
    const truncated = summary.length > 140 ? `${summary.slice(0, 140)}…` : summary;
    console.log(`  ${t.stepIndex}. [${t.personaId}] ${t.label}`);
    console.log(`     → ${t.outcome} ${truncated}`);
  }

  console.log('\nAssertions');
  console.log('----------');
  for (const a of report.assertions) {
    const mark = a.passed ? 'PASS' : 'FAIL';
    console.log(`  [${mark}] ${a.description}`);
    console.log(`         ${a.detail}`);
  }
  console.log(`\n${report.passed ? '✓ scenario passed' : '✗ scenario failed'}`);
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
