// Durable record of Baton's destructive GET /taint drain responses.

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
