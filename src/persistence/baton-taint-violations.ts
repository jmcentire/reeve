// Durable record of Baton's destructive GET /taint drain responses.

import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BatonTaintDrain } from '../observability/baton/taint-client.js';
import { getPool } from './pool.js';

export async function recordBatonTaintDrain(drain: BatonTaintDrain): Promise<number> {
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const insertedDrain = await client.query<{ id: string }>(
      `INSERT INTO baton_taint_drains (source_url, reported_count, raw_response)
       VALUES ($1, $2, $3::jsonb)
       RETURNING id`,
      [drain.sourceUrl, drain.reportedCount, JSON.stringify(drain.rawResponse)],
    );
    const drainId = insertedDrain.rows[0]?.id;
    if (!drainId) throw new Error('baton taint drain insert did not return an id');

    for (const violation of drain.violations) {
      await client.query(
        `INSERT INTO baton_taint_violations
           (drain_id, fingerprint, category, seed_node, observed_node, observed_in,
            allowed_nodes, baton_timestamp, trace_id, severity, raw_payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9, $10, $11::jsonb)`,
        [
          drainId,
          violation.fingerprint,
          violation.category,
          violation.seedNode,
          violation.observedNode,
          violation.observedIn,
          violation.allowedNodes,
          violation.timestamp || null,
          violation.traceId || null,
          violation.severity,
          JSON.stringify(violation.rawPayload),
        ],
      );
    }
    await client.query('COMMIT');
    return drain.violations.length;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Resolve the durable-spill directory. Read from process.env at CALL time
// (not the cached loadEnv) so the destination is always current and
// test-overridable — consistent with the alarms layer's other direct
// process.env reads (runner.ts, declarations.ts). Defaults to a stable
// per-host temp dir.
export function batonTaintSpillDir(): string {
  return process.env.REEVE_TAINT_SPILL_DIR ?? join(tmpdir(), 'reeve-taint-spill');
}

// Break-glass durable fallback for when recordBatonTaintDrain cannot commit.
// Baton's GET /taint drain is DESTRUCTIVE — the in-memory buffer is already
// cleared by the time we try to persist — so a failed DB write would erase the
// ONLY copy of the leak evidence. Before propagating a persist failure the
// caller spills the raw drained payload to a write-once forensic file on local
// disk (survives a transient DB outage). Returns the file path so it can be
// logged and surfaced on the page.
export async function spillBatonTaintDrain(
  drain: BatonTaintDrain,
  reason: string,
  dir: string = batonTaintSpillDir(),
): Promise<string> {
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = join(dir, `taint-drain-${stamp}-${randomUUID()}.json`);
  const record = {
    spilledAt: new Date().toISOString(),
    reason,
    sourceUrl: drain.sourceUrl,
    reportedCount: drain.reportedCount,
    violationCount: drain.violations.length,
    violations: drain.violations,
    rawResponse: drain.rawResponse,
  };
  // 'wx' = create-exclusive: a unique write-once artifact that never truncates
  // an existing file, so concurrent spills cannot corrupt one another.
  await writeFile(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', flag: 'wx' });
  return file;
}

export async function countRecentBatonTaintViolations(windowMs: number): Promise<number> {
  const pool = getPool();
  const result = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count
       FROM baton_taint_violations
      WHERE observed_at > now() - ($1::int || ' milliseconds')::interval`,
    [windowMs],
  );
  return Number(result.rows[0]?.count ?? 0);
}
