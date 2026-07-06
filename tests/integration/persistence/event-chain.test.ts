// Tessera-equivalent hash chain on the events table (#90). Verifies:
//   - chain links match between consecutive events
//   - verifyEventChain returns intact for an unmodified chain
//   - tampering (a forged backdated INSERT after dropping triggers)
//     is detected by verifyEventChain
//   - per-tenant chains are independent
//   - pre-chain rows (this_hash='') are tolerated and skipped

import { afterAll, describe, expect, it } from 'vitest';
import {
  computeEventHash,
  listRecentChainEvents,
  verifyEventChain,
} from '../../../src/persistence/event-chain.js';
import { appendEvent } from '../../../src/persistence/events.js';
import { closePool, getPool } from '../../../src/persistence/pool.js';
import {
  createTestTenant,
  registerTestHooks,
  withPrivilegedClient,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closePool();
});

describe('events hash chain', () => {
  it('links consecutive events: each prev_hash matches the previous this_hash', async () => {
    const tenant = await createTestTenant();
    const a = await appendEvent(tenant.id, {
      eventType: 'first',
      actor: 'system',
      payload: { n: 1 },
    });
    const b = await appendEvent(tenant.id, {
      eventType: 'second',
      actor: 'system',
      payload: { n: 2 },
    });
    const c = await appendEvent(tenant.id, {
      eventType: 'third',
      actor: 'system',
      payload: { n: 3 },
    });

    expect(a.prevHash).toBeNull();
    expect(a.thisHash).toMatch(/^[0-9a-f]{64}$/);
    expect(b.prevHash).toBe(a.thisHash);
    expect(b.thisHash).not.toBe(a.thisHash);
    expect(c.prevHash).toBe(b.thisHash);
  });

  it('verifyEventChain returns intact for an unmodified chain', async () => {
    const tenant = await createTestTenant();
    await appendEvent(tenant.id, { eventType: 'e1', actor: 'system', payload: { x: 1 } });
    await appendEvent(tenant.id, { eventType: 'e2', actor: 'system', payload: { x: 2 } });
    await appendEvent(tenant.id, { eventType: 'e3', actor: 'system', payload: { x: 3 } });

    const result = await verifyEventChain(tenant.id);
    expect(result.tamperedAtEventId).toBeNull();
    expect(result.tamperedReason).toBeNull();
    expect(result.chainedEvents).toBe(3);
    expect(result.preChainEvents).toBe(0);
  });

  it('listRecentChainEvents returns chained events newest-first with linkage (operator chain view)', async () => {
    const tenant = await createTestTenant();
    const a = await appendEvent(tenant.id, { eventType: 'e1', actor: 'system', payload: { x: 1 } });
    const b = await appendEvent(tenant.id, {
      eventType: 'e2',
      actor: 'operator',
      payload: { x: 2 },
    });
    const c = await appendEvent(tenant.id, { eventType: 'e3', actor: 'system', payload: { x: 3 } });

    const recent = await listRecentChainEvents(tenant.id, 20);
    // Newest first (chain_seq DESC).
    expect(recent.map((e) => e.id)).toEqual([c.id, b.id, a.id]);
    // Fields + hash linkage the operator chain view renders.
    expect(recent[0]?.eventType).toBe('e3');
    expect(recent[1]?.actor).toBe('operator');
    expect(recent[0]?.thisHash).toBe(c.thisHash);
    expect(recent[0]?.prevHash).toBe(b.thisHash);
    expect(recent[2]?.prevHash).toBeNull();

    // The limit is honored.
    const limited = await listRecentChainEvents(tenant.id, 2);
    expect(limited.map((e) => e.id)).toEqual([c.id, b.id]);
  });

  it('detects tampering when a payload is mutated post-write', async () => {
    const tenant = await createTestTenant();
    await appendEvent(tenant.id, { eventType: 'e1', actor: 'system', payload: { x: 1 } });
    const target = await appendEvent(tenant.id, {
      eventType: 'e2',
      actor: 'system',
      payload: { x: 2 },
    });
    await appendEvent(tenant.id, { eventType: 'e3', actor: 'system', payload: { x: 3 } });

    // Simulate a PRIVILEGED attacker (table owner / DBA) who bypasses BOTH
    // the append-only trigger AND the grant-level append-only protection to
    // rewrite history. Post-GAP-F-005 the application role (`reeve`) has
    // UPDATE/DELETE on events REVOKEd, so it can no longer do this at all —
    // only a privileged role can, which is exactly the residual threat the
    // chain verifier exists to detect. We therefore run the forging UPDATE on
    // the privileged (superuser) connection. The DDL + UPDATE are wrapped in
    // a transaction so the trigger-disable does not leak to other connections.
    await withPrivilegedClient(async (client) => {
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant.id]);
        await client.query('ALTER TABLE events DISABLE TRIGGER events_no_update');
        await client.query(`UPDATE events SET payload = '{"x": 999}'::jsonb WHERE id = $1`, [
          target.id,
        ]);
        await client.query('ALTER TABLE events ENABLE TRIGGER events_no_update');
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });

    const result = await verifyEventChain(tenant.id);
    expect(result.tamperedAtEventId).toBe(target.id);
    expect(result.tamperedReason).toMatch(/recomputed this_hash .* does not match stored/);
  });

  it('detects tampering when a fabricated event is inserted into the chain', async () => {
    const tenant = await createTestTenant();
    const a = await appendEvent(tenant.id, {
      eventType: 'e1',
      actor: 'system',
      payload: { x: 1 },
    });
    await appendEvent(tenant.id, {
      eventType: 'e2',
      actor: 'system',
      payload: { x: 2 },
    });

    // Insert a fabricated event between A and (the real) B, forging
    // its prev_hash to point at A but leaving (real) B's prev_hash
    // unchanged — simulating an attacker who forgets to fix up the
    // downstream link. Verifier must catch the broken link.
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant.id]);
      const fakeId = '00000000-0000-4000-8000-deadbeefdead';
      const occurredAt = new Date(a.occurredAt.getTime() + 1);
      const fakeEvent = {
        id: fakeId,
        tenantId: tenant.id,
        eventType: 'forged',
        actor: 'attacker',
        correlationId: null,
        payload: { x: 999 },
        occurredAt,
        prevHash: a.thisHash,
      };
      const fakeHash = computeEventHash(fakeEvent);
      await client.query(
        `INSERT INTO events (id, tenant_id, event_type, actor, correlation_id, payload,
                             occurred_at, prev_hash, this_hash)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
        [
          fakeId,
          tenant.id,
          'forged',
          'attacker',
          null,
          JSON.stringify({ x: 999 }),
          occurredAt,
          a.thisHash,
          fakeHash,
        ],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    const result = await verifyEventChain(tenant.id);
    expect(result.tamperedAtEventId).not.toBeNull();
    expect(result.tamperedReason).toMatch(/prev_hash/);
  });

  it('keeps per-tenant chains independent', async () => {
    const tenantA = await createTestTenant();
    const tenantB = await createTestTenant();

    const a1 = await appendEvent(tenantA.id, {
      eventType: 'a1',
      actor: 'system',
      payload: { tenant: 'A' },
    });
    const b1 = await appendEvent(tenantB.id, {
      eventType: 'b1',
      actor: 'system',
      payload: { tenant: 'B' },
    });
    const a2 = await appendEvent(tenantA.id, {
      eventType: 'a2',
      actor: 'system',
      payload: { tenant: 'A' },
    });

    // Chain A: a1 -> a2. Chain B: standalone b1 with prev_hash = NULL.
    expect(a1.prevHash).toBeNull();
    expect(a2.prevHash).toBe(a1.thisHash);
    expect(b1.prevHash).toBeNull();
    // Tenant B's chain head is *not* the tenant A head.
    expect(b1.thisHash).not.toBe(a1.thisHash);

    const verifyA = await verifyEventChain(tenantA.id);
    const verifyB = await verifyEventChain(tenantB.id);
    expect(verifyA.tamperedAtEventId).toBeNull();
    expect(verifyA.chainedEvents).toBe(2);
    expect(verifyB.tamperedAtEventId).toBeNull();
    expect(verifyB.chainedEvents).toBe(1);
  });

  it('tolerates pre-chain events (this_hash="") and chains forward from the first chained event', async () => {
    const tenant = await createTestTenant();

    // Insert a pre-chain row directly — simulating an event written
    // before the migration ran.
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenant.id]);
      await client.query(
        `INSERT INTO events (tenant_id, event_type, actor, payload, prev_hash, this_hash)
         VALUES ($1, 'pre_chain', 'system', '{}'::jsonb, NULL, '')`,
        [tenant.id],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    // Now write through appendEvent, which extends the chain.
    await appendEvent(tenant.id, { eventType: 'first_chained', actor: 'system' });
    await appendEvent(tenant.id, { eventType: 'second_chained', actor: 'system' });

    const result = await verifyEventChain(tenant.id);
    expect(result.tamperedAtEventId).toBeNull();
    expect(result.chainedEvents).toBe(2);
    expect(result.preChainEvents).toBe(1);
  });
});
