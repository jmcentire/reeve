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
  'bob-plumbing-marketing',
  'cross-tenant-isolation',
];

async function main(): Promise<number> {
  const scenarioId = process.argv[2];
  if (!scenarioId) {
    console.error('Usage: simulate <scenario-id>');
    console.error(`Available scenarios: ${AVAILABLE_SCENARIOS.join(', ')}`);
    return 2;
  }

  if (!AVAILABLE_SCENARIOS.includes(scenarioId)) {
    console.error(`Unknown scenario '${scenarioId}'`);
    console.error(`Available scenarios: ${AVAILABLE_SCENARIOS.join(', ')}`);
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
  } else {
    const { buildCrossTenantIsolation } = await import(
      '../simulation/scenarios/cross-tenant-isolation.js'
    );
    built = buildCrossTenantIsolation();
  }

  console.log(`▶ ${built.scenario.id}: ${built.scenario.description}\n`);
  const report = await runScenario(built);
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
