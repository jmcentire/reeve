// Demo-provisioning CLI. One command that mints a self-contained, seeded demo
// tenant with an owner login, so someone can click a link and land in the
// operator console populated with realistic sample data.
//
// Usage:
//   npm run seed:demo -- [--archetype hvac|plumbing|therapy|salon|…]
//                        [--email <addr>] [--base-url <url>]
//                        [--seed <master>] [--confirm-prod]
//
// Examples:
//   npm run seed:demo -- --archetype hvac
//   npm run seed:demo -- --archetype therapy --email demo@acme.test
//   npm run seed:demo -- --archetype hvac --base-url https://app.reeve.tools --confirm-prod
//
// What it prints: a SUMMARY (tenant id, operator email, corpus row counts) plus
// the full clickable LOGIN URL — the demo link. The login URL carries a
// magic-link token that signs in AS the demo owner operator (and nobody else).
//
// Implementation note (the loadEnv import-order trap — same as seed.ts /
// simulate.ts): env defaults MUST be set BEFORE any module that calls loadEnv()
// is imported. ES imports are hoisted, so this entry is import-free at the top
// level; everything app-side loads via dynamic import inside main() AFTER env +
// the production-shape guard have run.

process.env.NODE_ENV = process.env.NODE_ENV ?? 'development';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'error';
process.env.SIGNET_STUB_ENCRYPTION_KEY =
  process.env.SIGNET_STUB_ENCRYPTION_KEY ?? 'test-encryption-key-not-for-production-use';
process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgres://reeve:reeve_dev_password@localhost:5432/reeve_test?sslmode=disable';

// The flagship demo is a Texas-based HVAC shop (Jeremy, 2026-07-08).
const DEFAULT_ARCHETYPE = 'hvac';
// Sensible public default so a plain run prints a real-looking link; overridden
// by --base-url or REEVE_BASE_URL. This is only a display string — no request is
// made against it here.
const DEFAULT_BASE_URL = 'https://app.reeve.tools';

interface DemoArgs {
  readonly archetype: string;
  readonly email: string | undefined;
  readonly baseUrl: string;
  readonly masterSeed: string | undefined;
  readonly confirmProd: boolean;
}

function readFlagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function isParseableUrl(candidate: string): boolean {
  try {
    const parsed = new URL(candidate);
    return parsed.protocol.length > 0;
  } catch {
    return false;
  }
}

function parseArgs(argv: readonly string[]): DemoArgs | { readonly error: string } {
  const archetype = readFlagValue(argv, '--archetype') ?? DEFAULT_ARCHETYPE;
  if (archetype.startsWith('--')) {
    return { error: '--archetype requires a value' };
  }

  const email = readFlagValue(argv, '--email');
  if (email !== undefined && (email.startsWith('--') || !email.includes('@'))) {
    return { error: `--email must be an email address (got '${email}')` };
  }

  const baseUrl =
    readFlagValue(argv, '--base-url') ?? process.env.REEVE_BASE_URL ?? DEFAULT_BASE_URL;
  // Validate the base URL early so we fail before touching the DB.
  if (!isParseableUrl(baseUrl)) {
    return { error: `--base-url must be a valid URL (got '${baseUrl}')` };
  }

  const masterSeed = readFlagValue(argv, '--seed');

  return {
    archetype,
    email,
    baseUrl,
    masterSeed,
    confirmProd: argv.includes('--confirm-prod'),
  };
}

// "Looks production-shaped" heuristic (mirrors src/bin/seed.ts /
// ops/scripts/provision-tenant.ts): anything not localhost / *.example.* / a
// *_test database is treated as production and demands --confirm-prod, so a
// misaimed DATABASE_URL cannot silently write demo data into a real database.
function looksProdDatabaseUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    if (host === 'localhost' || host === '127.0.0.1') return false;
    if (host.endsWith('.example') || host.includes('.example.')) return false;
    if (/test/i.test(parsed.pathname)) return false;
    return true;
  } catch {
    // Unparseable connection string — treat conservatively as production.
    return true;
  }
}

function usage(): string {
  return [
    'Usage: seed:demo [--archetype plumbing|therapy|salon|…] [--email <addr>]',
    '                 [--base-url <url>] [--seed <master>] [--confirm-prod]',
    '',
    'Mints a self-contained, seeded demo tenant + owner login and prints the',
    'clickable login URL. Idempotent by operator email (re-running reuses the',
    'existing demo instead of minting a second tenant).',
  ].join('\n');
}

interface SummaryShape {
  readonly tenantId: string;
  readonly tenantName: string;
  readonly operatorEmail: string;
  readonly loginUrl: string;
  readonly magicLinkExpiresAt: Date;
  readonly reused: boolean;
  readonly generatorCounts: Readonly<Record<string, number>>;
  readonly customersTotal: number;
  readonly customersRecent: number;
  readonly pendingActions: number;
}

function printSummary(summary: SummaryShape, archetype: string): void {
  const state = summary.reused ? 'reused existing demo' : 'provisioned new demo';
  console.log(`\n▶ seed:demo — ${state} (archetype: ${archetype})`);
  console.log('  ------------------------------------------------------------');
  console.log(`  tenant id     : ${summary.tenantId}`);
  console.log(`  tenant name   : ${summary.tenantName}`);
  console.log(`  operator email: ${summary.operatorEmail}`);
  console.log(
    `  corpus        : customers=${summary.customersTotal} (recent ${summary.customersRecent}) ` +
      `pendingActions=${summary.pendingActions}`,
  );
  if (Object.keys(summary.generatorCounts).length > 0) {
    const seeded = Object.entries(summary.generatorCounts)
      .map(([k, v]) => `${k}=${v}`)
      .join(' ');
    console.log(`  seeded        : ${seeded}`);
  }
  console.log(`  link expires  : ${summary.magicLinkExpiresAt.toISOString()}`);
  console.log('  ------------------------------------------------------------');
  console.log('  LOGIN URL (click to enter the demo operator console):');
  console.log(`  ${summary.loginUrl}`);
  console.log('  ------------------------------------------------------------\n');
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const parsed = parseArgs(argv);
  if ('error' in parsed) {
    console.error(`seed:demo: ${parsed.error}\n`);
    console.error(usage());
    return 2;
  }

  const databaseUrl = process.env.DATABASE_URL ?? '';
  const isProd = process.env.NODE_ENV === 'production' || looksProdDatabaseUrl(databaseUrl);
  if (isProd && !parsed.confirmProd) {
    const nodeEnv = process.env.NODE_ENV ?? 'unset';
    console.error(
      `seed:demo: refusing to seed a production-shaped DATABASE_URL without --confirm-prod.\n           NODE_ENV=${nodeEnv} DATABASE_URL host looks non-local.\n           Re-run with --confirm-prod only if seeding a demo tenant here is intentional.`,
    );
    return 2;
  }

  // Dynamic imports AFTER env + guard (the loadEnv trap).
  const { getVertical } = await import('../domain/vertical-catalog.js');
  if (!getVertical(parsed.archetype)) {
    console.error(`seed:demo: unknown archetype '${parsed.archetype}'`);
    console.error("           pass a vertical id (e.g. 'plumbing', 'therapy', 'salon').");
    return 2;
  }

  const { provisionDemoTenant } = await import('../seed/demo-tenant.js');
  const result = await provisionDemoTenant({
    archetype: parsed.archetype,
    baseUrl: parsed.baseUrl,
    ...(parsed.email !== undefined ? { email: parsed.email } : {}),
    ...(parsed.masterSeed !== undefined ? { masterSeed: parsed.masterSeed } : {}),
  });

  printSummary(
    {
      tenantId: result.tenantId,
      tenantName: result.tenantName,
      operatorEmail: result.operatorEmail,
      loginUrl: result.loginUrl,
      magicLinkExpiresAt: result.magicLinkExpiresAt,
      reused: result.reused,
      generatorCounts: result.generatorCounts,
      customersTotal: result.customersTotal,
      customersRecent: result.customersRecent,
      pendingActions: result.pendingActions,
    },
    parsed.archetype,
  );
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
