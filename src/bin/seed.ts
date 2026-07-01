// Seed CLI (plan 04, Phase 4). One command to seed a realistic, temporally
// varied, masked corpus through reeve's production paths, reproducibly from a
// fixed master seed.
//
// Usage:
//   npm run seed -- <generator-id> [--tenants N] [--seed <master>]
//                                  [--archetypes a,b,c] [--now <iso>]
//                                  [--target dev|demo] [--confirm-prod]
//
// Examples:
//   npm run seed -- long-tail-history --tenants 3 --archetypes plumbing,therapy,salon
//   npm run seed -- busy-week --tenants 1 --seed demo-v1 --target demo
//
// Implementation note (the loadEnv import-order trap — same as simulate.ts):
// env defaults MUST be set BEFORE any module that calls loadEnv() is imported.
// ES imports are hoisted, so this entry is import-free at the top level;
// everything app-side loads via dynamic import inside main() AFTER env + the
// production-shape guard have run. A static import would pin the wrong
// DATABASE_URL (and would run before the --target override could take effect).

process.env.NODE_ENV = process.env.NODE_ENV ?? 'development';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'error';
process.env.SIGNET_STUB_ENCRYPTION_KEY =
  process.env.SIGNET_STUB_ENCRYPTION_KEY ?? 'test-encryption-key-not-for-production-use';
process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgres://reeve:reeve_dev_password@localhost:5432/reeve_test?sslmode=disable';

// Default master seed — fixed so a plain `npm run seed -- <gen>` is reproducible
// run over run. Override with --seed for a distinct but still-deterministic
// corpus.
const DEFAULT_MASTER_SEED = 'reeve-seed-v1';
const DEFAULT_ARCHETYPES = ['plumbing', 'therapy', 'salon'];

interface SeedArgs {
  readonly generatorId: string;
  readonly tenants: number;
  readonly masterSeed: string;
  readonly archetypes: readonly string[];
  readonly nowOverride?: Date;
  readonly target: 'dev' | 'demo';
  readonly confirmProd: boolean;
}

function readFlagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function parseArgs(argv: readonly string[]): SeedArgs | { readonly error: string } {
  const positional = argv.filter((a) => !a.startsWith('--'));
  const generatorId = positional[0];
  if (!generatorId) {
    return { error: 'missing <generator-id>' };
  }

  const tenantsRaw = readFlagValue(argv, '--tenants');
  const tenants = tenantsRaw ? Number.parseInt(tenantsRaw, 10) : 1;
  if (!Number.isInteger(tenants) || tenants < 1) {
    return { error: `--tenants must be a positive integer (got '${tenantsRaw}')` };
  }

  const masterSeed = readFlagValue(argv, '--seed') ?? DEFAULT_MASTER_SEED;

  const archetypesRaw = readFlagValue(argv, '--archetypes');
  const archetypes = archetypesRaw
    ? archetypesRaw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : DEFAULT_ARCHETYPES;

  const nowRaw = readFlagValue(argv, '--now');
  let nowOverride: Date | undefined;
  if (nowRaw !== undefined) {
    const parsed = new Date(nowRaw);
    if (Number.isNaN(parsed.getTime())) {
      return { error: `--now must be an ISO date (got '${nowRaw}')` };
    }
    nowOverride = parsed;
  }

  const targetRaw = readFlagValue(argv, '--target') ?? 'dev';
  if (targetRaw !== 'dev' && targetRaw !== 'demo') {
    return { error: `--target must be 'dev' or 'demo' (got '${targetRaw}')` };
  }

  return {
    generatorId,
    tenants,
    masterSeed,
    archetypes,
    ...(nowOverride ? { nowOverride } : {}),
    target: targetRaw,
    confirmProd: argv.includes('--confirm-prod'),
  };
}

// "Looks production-shaped" heuristic (mirrors ops/scripts/provision-tenant.ts):
// anything not localhost / *.example.* / a *_test database is treated as
// production and demands --confirm-prod, so a misaimed DATABASE_URL cannot
// silently write masked junk into a real database.
function looksProdDatabaseUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    if (host === 'localhost' || host === '127.0.0.1') return false;
    if (host.endsWith('.example') || host.includes('.example.')) return false;
    // A database named *_test / *test is a test DB regardless of host.
    if (/test/i.test(parsed.pathname)) return false;
    return true;
  } catch {
    // Unparseable connection string — treat conservatively as production.
    return true;
  }
}

function usage(): string {
  return [
    'Usage: seed <generator-id> [--tenants N] [--seed <master>]',
    '            [--archetypes a,b,c] [--now <iso>] [--target dev|demo] [--confirm-prod]',
    '',
    'Seeds a masked, temporally-varied corpus through production paths.',
    'The SAME generators serve dev and demo (only the target DB / resolver differs).',
  ].join('\n');
}

interface ReportShape {
  readonly createdTenantIds: readonly string[];
  readonly perTenant: ReadonlyArray<{
    readonly tenantId: string;
    readonly generatorId: string;
    readonly counts: Readonly<Record<string, number>>;
  }>;
}

function printReport(report: ReportShape, args: SeedArgs): void {
  console.log(`\n▶ seed '${args.generatorId}' — ${report.createdTenantIds.length} tenant(s)`);
  console.log(`  master seed: ${args.masterSeed}   target: ${args.target}`);
  console.log('  ------------------------------------------------------------');
  for (const t of report.perTenant) {
    const summary = Object.entries(t.counts)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ');
    console.log(`  ${t.tenantId}`);
    console.log(`    [${t.generatorId}] ${summary}`);
  }
  console.log('  ------------------------------------------------------------');
  console.log(`✓ seeded ${report.createdTenantIds.length} tenant(s) (no auto-cleanup)\n`);
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const parsed = parseArgs(argv);
  if ('error' in parsed) {
    console.error(`seed: ${parsed.error}\n`);
    console.error(usage());
    return 2;
  }

  // --target demo prefers a dedicated demo database when one is configured. The
  // resolver and every generator stay identical; only the target DB differs —
  // the plan's exit requirement that one generator set serves demo and (later)
  // shards. Set BEFORE any app import so loadEnv() caches the right URL.
  if (parsed.target === 'demo' && process.env.DEMO_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.DEMO_DATABASE_URL;
  }

  const databaseUrl = process.env.DATABASE_URL ?? '';
  const isProd = process.env.NODE_ENV === 'production' || looksProdDatabaseUrl(databaseUrl);
  if (isProd && !parsed.confirmProd) {
    console.error(
      `seed: refusing to seed a production-shaped DATABASE_URL without --confirm-prod.\n      NODE_ENV=${process.env.NODE_ENV ?? 'unset'} DATABASE_URL host looks non-local.\n      Re-run with --confirm-prod only if seeding masked demo data here is intentional.`,
    );
    return 2;
  }

  // Dynamic imports AFTER env + guard (the loadEnv trap). The generators barrel
  // is imported transitively by corpus.ts, but import it explicitly too so the
  // registry is populated before the "unknown generator" check gives a clean
  // error rather than a stack trace.
  await import('../seed/generators/index.js');
  const corpus = await import('../seed/corpus.js');
  const { listSeedGenerators } = await import('../seed/registry.js');

  const generators = listSeedGenerators().map((g) => g.id);
  if (!generators.includes(parsed.generatorId)) {
    console.error(`seed: unknown generator '${parsed.generatorId}'`);
    console.error(`      available: ${generators.join(', ')}`);
    return 2;
  }

  const report = await corpus.seed({
    generatorId: parsed.generatorId,
    archetypeIds: parsed.archetypes,
    tenantCount: parsed.tenants,
    masterSeed: parsed.masterSeed,
    ...(parsed.nowOverride ? { nowOverride: parsed.nowOverride } : {}),
  });

  printReport(report, parsed);
  return 0;
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
