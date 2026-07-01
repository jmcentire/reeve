// SEQ16 — the Tessera exporter must be single-flight. Two overlapping
// runs would attest the same unattested event range with different
// batch_ids and insert TWO receipts off the same prev_root_hash — forking
// the audit chain (the next run's prev_root_hash becomes non-deterministic).
// Real Postgres; the fork, if it existed, would be visible as >1 receipt
// row for one event range.
//
// Scenarios:
//   1. Two concurrent exportAttestationOnce() calls → exactly ONE attests,
//      the other is a no-op; a SINGLE receipt covers the range and every
//      event carries that one batch_id (no fork).
//   2. Sequential runs advance prev_root_hash monotonically (batch N+1's
//      prev_root_hash == batch N's root_hash); a run with nothing new is a
//      no-op that adds no receipt.

import { generateKeyPairSync } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TenantId } from '../../../src/domain/types.js';
import {
  __test_setSigningKeyOverride,
  exportAttestationOnce,
} from '../../../src/observability/tessera/exporter.js';
import { closeAuthPool, getAuthPool } from '../../../src/persistence/auth-pool.js';
import { appendEvent } from '../../../src/persistence/events.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
  withPrivilegedClient,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

beforeEach(async () => {
  // Inject a real Ed25519 signer so the attest path runs. The env is
  // process-cached under vitest isolate:false and carries no TESSERA key,
  // so per-test env injection is impossible; this seam is the supported way.
  const { privateKey } = generateKeyPairSync('ed25519');
  __test_setSigningKeyOverride({ key: privateKey, id: 'test-ed25519' });

  // Deterministic slate: drop any receipts and neutralize any stray
  // unattested events so this test's batch contains only its own events.
  // tessera_attested_at is a watermark column the append-only trigger
  // permits updating, so no trigger-disable is needed.
  await withPrivilegedClient(async (client) => {
    await client.query('TRUNCATE tessera_receipts');
    await client.query(
      'UPDATE events SET tessera_attested_at = now() WHERE tessera_attested_at IS NULL',
    );
  });
});

afterEach(() => {
  __test_setSigningKeyOverride(null);
});

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

async function receiptCount(): Promise<number> {
  const r = await getAuthPool().query<{ c: string }>(
    'SELECT count(*)::text AS c FROM tessera_receipts',
  );
  return Number(r.rows[0]?.c ?? 0);
}

async function eventBatchIds(tenantId: TenantId): Promise<readonly (string | null)[]> {
  const r = await getAuthPool().query<{ tessera_batch_id: string | null }>(
    'SELECT tessera_batch_id FROM events WHERE tenant_id = $1 ORDER BY chain_seq ASC',
    [tenantId],
  );
  return r.rows.map((row) => row.tessera_batch_id);
}

// Mirror the exporter's own ordering (occurred_at ASC, id ASC) to compute
// the expected root hash without depending on wall-clock tie behaviour.
async function expectedRootHash(tenantId: TenantId): Promise<string | undefined> {
  const r = await getAuthPool().query<{ this_hash: string }>(
    'SELECT this_hash FROM events WHERE tenant_id = $1 ORDER BY occurred_at ASC, id ASC',
    [tenantId],
  );
  return r.rows[r.rows.length - 1]?.this_hash;
}

describe('SEQ16 — Tessera exporter is single-flight', () => {
  it('two concurrent exports produce a single, unforked batch', async () => {
    const tenant = await createTestTenant();
    await appendEvent(tenant.id, { eventType: 'e1', actor: 'system', payload: { n: 1 } });
    await appendEvent(tenant.id, { eventType: 'e2', actor: 'system', payload: { n: 2 } });
    await appendEvent(tenant.id, { eventType: 'e3', actor: 'system', payload: { n: 3 } });

    const [r1, r2] = await Promise.all([exportAttestationOnce(), exportAttestationOnce()]);

    // Exactly one invocation attested. Without the lock, BOTH would attest
    // the same range and write two divergent receipts (the fork).
    const attestedResults = [r1, r2].filter((r) => r.status === 'attested');
    expect(attestedResults).toHaveLength(1);

    // The other invocation is a pure no-op: it took no lock (skip) or
    // observed nothing left to do — never a second receipt.
    const loser = [r1, r2].find((r) => r.status !== 'attested');
    expect(loser).toBeDefined();
    expect(loser?.status === 'no_op' || loser?.status === 'no_events').toBe(true);

    // A SINGLE receipt covers the range — the anti-fork invariant.
    expect(await receiptCount()).toBe(1);

    const attested = attestedResults[0];
    if (!attested || attested.status !== 'attested') {
      throw new Error('expected exactly one attested result');
    }
    const { receipt } = attested;
    expect(receipt.prev_root_hash).toBeNull(); // first batch after truncate
    expect(receipt.batch_size).toBe(3);
    expect(receipt.root_hash).toBe(await expectedRootHash(tenant.id));

    // Every event carries the ONE receipt's batch_id (not split across two).
    const batchIds = await eventBatchIds(tenant.id);
    expect(batchIds).toHaveLength(3);
    for (const id of batchIds) {
      expect(id).toBe(receipt.batch_id);
    }

    // The persisted receipt matches what was returned.
    const rows = await getAuthPool().query<{
      batch_id: string;
      root_hash: string;
      prev_root_hash: string | null;
    }>('SELECT batch_id, root_hash, prev_root_hash FROM tessera_receipts');
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.batch_id).toBe(receipt.batch_id);
    expect(rows.rows[0]?.root_hash).toBe(receipt.root_hash);
    expect(rows.rows[0]?.prev_root_hash).toBeNull();
  });

  it('sequential runs advance prev_root_hash monotonically without forking', async () => {
    const tenant = await createTestTenant();
    await appendEvent(tenant.id, { eventType: 'a1', actor: 'system', payload: { n: 1 } });
    await appendEvent(tenant.id, { eventType: 'a2', actor: 'system', payload: { n: 2 } });

    const first = await exportAttestationOnce();
    if (first.status !== 'attested') {
      throw new Error(`expected attested, got ${first.status}`);
    }
    expect(first.receipt.prev_root_hash).toBeNull();
    expect(first.receipt.batch_size).toBe(2);

    // New events land after the first batch.
    await appendEvent(tenant.id, { eventType: 'a3', actor: 'system', payload: { n: 3 } });
    await appendEvent(tenant.id, { eventType: 'a4', actor: 'system', payload: { n: 4 } });

    const second = await exportAttestationOnce();
    if (second.status !== 'attested') {
      throw new Error(`expected attested, got ${second.status}`);
    }

    // The chain advances: batch 2's prev_root_hash links to batch 1's root.
    expect(second.receipt.prev_root_hash).toBe(first.receipt.root_hash);
    expect(second.receipt.batch_id).not.toBe(first.receipt.batch_id);
    expect(second.receipt.batch_size).toBe(2);

    // Two receipts, one linear chain — no fork.
    expect(await receiptCount()).toBe(2);

    // A run with nothing new is a no-op; it must NOT append a receipt.
    const third = await exportAttestationOnce();
    expect(third.status).toBe('no_events');
    expect(await receiptCount()).toBe(2);
  });
});
