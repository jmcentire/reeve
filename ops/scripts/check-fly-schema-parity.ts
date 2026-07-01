// Compare the target Fly app's schema_migrations manifest to the local
// migration manifest before a deploy. This is intentionally a gate, not a
// migration runner: applying migrations requires an owner-role connection and
// must remain an explicit operational action.

import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import {
  type SchemaManifest,
  schemaManifestFromMigrationFilenames,
} from '../../src/ops/schema-parity.js';

const MIGRATIONS_DIR = 'db/migrations';

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function readLocalMigrationManifest(root = process.cwd()): Promise<SchemaManifest> {
  const filenames = (await readdir(join(root, MIGRATIONS_DIR))).filter((name) =>
    name.endsWith('.sql'),
  );
  return schemaManifestFromMigrationFilenames(filenames);
}

export function buildRemoteSchemaCheckCommand(manifest: SchemaManifest): string {
  const remoteScript = `
import { createHash } from 'node:crypto';
import { Client } from 'pg';

const expected = {
  count: Number(process.env.EXPECTED_COUNT),
  latest: process.env.EXPECTED_LATEST || null,
  hash: process.env.EXPECTED_HASH,
};

const client = new Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 5000 });
let exitCode = 0;
try {
  await client.connect();
  const result = await client.query('SELECT version FROM schema_migrations ORDER BY version');
  const versions = result.rows.map((row) => String(row.version));
  const actual = {
    count: versions.length,
    latest: versions.at(-1) || null,
    hash: createHash('sha256').update(versions.join('\\n')).digest('hex'),
  };
  const ok =
    actual.count === expected.count &&
    actual.latest === expected.latest &&
    actual.hash === expected.hash;
  console.log(JSON.stringify({ ok, expected, actual }));
  if (!ok) exitCode = 1;
} catch (error) {
  console.error(JSON.stringify({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  }));
  exitCode = 1;
} finally {
  try {
    await client.end();
  } catch {}
}
process.exitCode = exitCode;
`.trim();
  const encoded = Buffer.from(remoteScript, 'utf8').toString('base64');

  return [
    `export EXPECTED_COUNT=${shellQuote(String(manifest.count))} EXPECTED_LATEST=${shellQuote(manifest.latest ?? '')} EXPECTED_HASH=${shellQuote(manifest.hash)}`,
    `echo ${shellQuote(encoded)} | base64 -d | node --input-type=module`,
  ].join('; ');
}

interface FlySchemaParityRun {
  readonly output: string;
  readonly exitCode: number;
}

async function runFlySchemaParityCheck(app: string, command: string): Promise<FlySchemaParityRun> {
  return await new Promise((resolve, reject) => {
    // stdin is inherited so flyctl can negotiate the ssh session; stdout/stderr
    // are piped so we can INSPECT the remote {ok:...} JSON rather than trusting
    // flyctl's exit code (flyctl ssh console does not reliably forward the
    // remote command's exit status). Everything captured is still echoed
    // through so operators see the live output.
    const child = spawn(
      'flyctl',
      ['ssh', 'console', '-a', app, '-C', `sh -lc ${shellQuote(command)}`],
      {
        stdio: ['inherit', 'pipe', 'pipe'],
      },
    );
    let output = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      output += text;
      process.stdout.write(text);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      output += text;
      process.stderr.write(text);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ output, exitCode: code ?? 1 }));
  });
}

export interface RemoteParityResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface SchemaParityGateOutcome {
  readonly ok: boolean;
  readonly reason: string;
}

function tryParseJsonObject(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    // A non-JSON line (flyctl connection noise) is expected, not an error to
    // surface; skip it and keep scanning for the decisive {ok:...} payload.
    return null;
  }
}

// The remote command emits its verdict as a single-line JSON object carrying a
// boolean `ok` field — on stdout for the compared-manifest path and on stderr
// for the exception path. Scan every captured line and take the LAST such
// object as the decisive result. Returns null when no {ok:...} line is present.
export function parseRemoteParityResult(output: string): RemoteParityResult | null {
  let result: RemoteParityResult | null = null;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    const parsed = tryParseJsonObject(line);
    if (parsed === null || typeof parsed.ok !== 'boolean') continue;
    result =
      typeof parsed.error === 'string' ? { ok: parsed.ok, error: parsed.error } : { ok: parsed.ok };
  }
  return result;
}

// The gate's authority is the remote {ok:...} JSON, NOT flyctl's exit code.
// Fail closed on ok:false and on absent/malformed JSON regardless of the exit
// code (a schema-missing DB that reports ok:false while exiting 0 must NOT be
// treated as a pass); only an explicit ok:true is a pass. A genuine flyctl
// transport error yields no parseable {ok:...} payload and therefore also fails
// closed here (and a spawn failure rejects the run promise before we get here).
export function decideSchemaParityGate(output: string, exitCode: number): SchemaParityGateOutcome {
  const remote = parseRemoteParityResult(output);
  if (remote === null) {
    return {
      ok: false,
      reason: `no parseable remote {ok:...} result (flyctl exit code ${exitCode}); failing closed`,
    };
  }
  if (!remote.ok) {
    return {
      ok: false,
      reason: remote.error
        ? `remote schema-parity check failed: ${remote.error}`
        : 'remote schema-parity check reported ok:false',
    };
  }
  return { ok: true, reason: 'remote schema-parity check reported ok:true' };
}

interface ParsedArgs {
  readonly app: string;
  readonly root: string;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const appIndex = argv.indexOf('--app');
  const rootIndex = argv.indexOf('--root');
  const root = rootIndex >= 0 ? argv[rootIndex + 1] : process.cwd();
  if (!root) throw new Error('usage: check-fly-schema-parity.ts --app <fly-app> [--root <dir>]');

  if (appIndex >= 0) {
    const app = argv[appIndex + 1];
    if (!app) throw new Error('usage: check-fly-schema-parity.ts --app <fly-app> [--root <dir>]');
    return { app, root };
  }

  const app = argv[0];
  if (!app) throw new Error('usage: check-fly-schema-parity.ts --app <fly-app> [--root <dir>]');
  return { app, root };
}

async function main(): Promise<void> {
  const { app, root } = parseArgs(process.argv.slice(2));
  const manifest = await readLocalMigrationManifest(root);
  console.log(
    JSON.stringify({
      app,
      expected: {
        count: manifest.count,
        latest: manifest.latest,
        hash: manifest.hash,
      },
    }),
  );
  const { output, exitCode } = await runFlySchemaParityCheck(
    app,
    buildRemoteSchemaCheckCommand(manifest),
  );
  const outcome = decideSchemaParityGate(output, exitCode);
  console.log(
    JSON.stringify({
      gate: 'schema-parity',
      ok: outcome.ok,
      reason: outcome.reason,
      flyctlExitCode: exitCode,
    }),
  );
  if (!outcome.ok) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
