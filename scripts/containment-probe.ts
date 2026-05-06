#!/usr/bin/env -S node --import tsx
// Standalone containment probe. Mirrors the vitest-driven harness at
// `tests/integration/observability/containment-runtime.test.ts` but is
// callable from operations rehearsals and (eventually) from a deployed
// Reeve as a self-check endpoint.
//
// Each case here is one row of the capability matrix at
// docs/production-stability/containment-capability-matrix.md.
//
// Output is structured JSON when --json is set; otherwise human-readable.
//
// Usage:
//   npx tsx scripts/containment-probe.ts
//   npx tsx scripts/containment-probe.ts --json
//
// Exit code 0 if every CONTAINABLE case fired within budget AND every
// UNCONTAINABLE case overran. Exit code 1 if any case violated its
// expected verdict.

import http from 'node:http';
import type net from 'node:net';
import { Pool } from 'pg';

type Verdict = 'containable' | 'uncontainable';
type ProbeResult = {
  id: string;
  description: string;
  expected: Verdict;
  actual: Verdict;
  pass: boolean;
  elapsedMs: number;
  detail?: string;
};

const BUDGET_SLACK_MS = 200;
const results: ProbeResult[] = [];

async function record(
  id: string,
  description: string,
  expected: Verdict,
  fn: () => Promise<{ actual: Verdict; elapsedMs: number; detail?: string }>,
): Promise<void> {
  try {
    const r = await fn();
    results.push({ id, description, expected, ...r, pass: r.actual === expected });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    results.push({
      id,
      description,
      expected,
      actual: 'uncontainable',
      pass: false,
      elapsedMs: -1,
      detail,
    });
  }
}

// B1: Promise that never resolves
async function caseB1(): Promise<void> {
  await record('B1', 'Promise.race against AbortSignal.timeout', 'containable', async () => {
    const t0 = performance.now();
    const result = await Promise.race([
      new Promise<'hung'>(() => {
        // intentional: never resolves
      }),
      new Promise<'aborted'>((_, reject) => {
        const sig = AbortSignal.timeout(100);
        sig.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    ]).catch((e: Error) => e.message);
    const elapsedMs = performance.now() - t0;
    const actual: Verdict =
      result === 'aborted' && elapsedMs >= 95 && elapsedMs < 100 + BUDGET_SLACK_MS
        ? 'containable'
        : 'uncontainable';
    return { actual, elapsedMs, detail: `result=${result}` };
  });
}

// C1: Hung HTTP fetch
async function caseC1(): Promise<void> {
  const server = http.createServer((_req, _res) => {
    // never respond
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  try {
    await record(
      'C1',
      'fetch with AbortSignal.timeout against hung server',
      'containable',
      async () => {
        const t0 = performance.now();
        const result = await fetch(`http://127.0.0.1:${port}/`, {
          signal: AbortSignal.timeout(150),
        }).catch((e: Error) => e.name);
        const elapsedMs = performance.now() - t0;
        const aborted = ['AbortError', 'TimeoutError'].includes(String(result));
        const actual: Verdict =
          aborted && elapsedMs >= 140 && elapsedMs < 150 + BUDGET_SLACK_MS
            ? 'containable'
            : 'uncontainable';
        return { actual, elapsedMs, detail: `result=${String(result)}` };
      },
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// D1: pg statement_timeout
async function caseD1(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    results.push({
      id: 'D1',
      description: 'pg statement_timeout cancels pg_sleep',
      expected: 'containable',
      actual: 'uncontainable',
      pass: false,
      elapsedMs: -1,
      detail: 'DATABASE_URL not set; D1 skipped',
    });
    return;
  }
  const pool = new Pool({ connectionString: url, max: 2, idleTimeoutMillis: 5_000 });
  try {
    await record('D1', 'pg statement_timeout cancels pg_sleep', 'containable', async () => {
      const client = await pool.connect();
      try {
        await client.query("SET LOCAL statement_timeout = '200ms'");
        const t0 = performance.now();
        const result = await client
          .query('SELECT pg_sleep(10)')
          .catch((e: Error & { code?: string }) => e);
        const elapsedMs = performance.now() - t0;
        const code = (result as { code?: string }).code;
        const actual: Verdict =
          result instanceof Error && code === '57014' && elapsedMs >= 180 && elapsedMs < 200 + 500
            ? 'containable'
            : 'uncontainable';
        return { actual, elapsedMs, detail: `code=${code}` };
      } finally {
        client.release();
      }
    });
  } finally {
    await pool.end();
  }
}

// E1: Sync CPU burn ASSERTED to be UNCONTAINABLE
async function caseE1(): Promise<void> {
  await record('E1', 'sync CPU burn ignores AbortSignal', 'uncontainable', async () => {
    const sig = AbortSignal.timeout(50);
    const t0 = performance.now();
    const burnEnd = t0 + 200;
    let counter = 0;
    while (performance.now() < burnEnd) {
      counter++;
    }
    const elapsedMs = performance.now() - t0;
    const actual: Verdict = elapsedMs >= 195 && sig.aborted ? 'uncontainable' : 'containable';
    return { actual, elapsedMs, detail: `iterations=${counter}` };
  });
}

async function main() {
  const json = process.argv.includes('--json');

  await caseB1();
  await caseC1();
  await caseD1();
  await caseE1();

  const failed = results.filter((r) => !r.pass);

  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
  } else {
    for (const r of results) {
      const icon = r.pass ? 'OK' : 'FAIL';
      process.stdout.write(
        `[${icon.padEnd(4)}] ${r.id} (${r.elapsedMs.toFixed(0)}ms) ${r.description}\n`,
      );
      process.stdout.write(`        expected=${r.expected} actual=${r.actual}`);
      if (r.detail) process.stdout.write(` (${r.detail})`);
      process.stdout.write('\n');
    }
    process.stdout.write(`\noverall: ${failed.length === 0 ? 'OK' : `FAIL (${failed.length})`}\n`);
  }
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((e) => {
  process.stderr.write(
    `containment-probe: unhandled error: ${e instanceof Error ? e.stack : String(e)}\n`,
  );
  process.exit(2);
});
