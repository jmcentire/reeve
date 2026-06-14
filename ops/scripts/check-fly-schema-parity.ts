#!/usr/bin/env -S node --import tsx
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

async function runFlySchemaParityCheck(app: string, command: string): Promise<number> {
  return await new Promise((resolve, reject) => {
    const child = spawn(
      'flyctl',
      ['ssh', 'console', '-a', app, '-C', `sh -lc ${shellQuote(command)}`],
      {
        stdio: 'inherit',
      },
    );
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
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
  const code = await runFlySchemaParityCheck(app, buildRemoteSchemaCheckCommand(manifest));
  if (code !== 0) process.exit(code);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
