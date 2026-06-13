// The events table is the audit chain. Once written, an event is canonical
// and cannot be modified or deleted by application code.
//
// Enforcement is layered (GAP-F-005):
//   1. Grant level (primary): the application role has UPDATE/DELETE REVOKEd
//      (20260613075422_events_revoke_update_delete), so the privilege is gone
//      at the catalog. UPDATE/DELETE fail with "permission denied" before any
//      trigger runs — this holds even if a privileged role disables triggers.
//   2. Triggers (defense-in-depth): the append-only triggers
//      (20260427211000_events_append_only) raise on UPDATE/DELETE/TRUNCATE.
//      TRUNCATE is not covered by table UPDATE/DELETE privileges, so the
//      trigger is what blocks it for the app role.

import { afterAll, describe, expect, it } from 'vitest';
import { appendEvent } from '../../../src/persistence/events.js';
import { closePool } from '../../../src/persistence/pool.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import { createTestTenant, registerTestHooks } from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closePool();
});

describe('events table immutability', () => {
  it('allows INSERT', async () => {
    const tenant = await createTestTenant();
    const event = await appendEvent(tenant.id, {
      eventType: 'test_event',
      actor: 'system',
      payload: { hello: 'world' },
    });
    expect(event.id).toBeTypeOf('string');
    expect(event.eventType).toBe('test_event');
    expect(event.payload).toEqual({ hello: 'world' });
  });

  it('rejects UPDATE: the app role lacks the privilege (permission denied)', async () => {
    const tenant = await createTestTenant();
    const event = await appendEvent(tenant.id, { eventType: 'will_not_update', actor: 'system' });

    // Post-F-005 the privilege is REVOKEd, so the engine denies the statement
    // before the append-only trigger runs. This is the stronger guarantee:
    // it cannot be bypassed by disabling the trigger.
    await expect(
      withTenant(tenant.id, async (client) =>
        client.query(`UPDATE events SET event_type = 'mutated' WHERE id = $1`, [event.id]),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('rejects DELETE: the app role lacks the privilege (permission denied)', async () => {
    const tenant = await createTestTenant();
    const event = await appendEvent(tenant.id, { eventType: 'will_not_delete', actor: 'system' });

    await expect(
      withTenant(tenant.id, async (client) =>
        client.query('DELETE FROM events WHERE id = $1', [event.id]),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('rejects TRUNCATE with the append-only error', async () => {
    const tenant = await createTestTenant();
    await appendEvent(tenant.id, { eventType: 'will_not_truncate', actor: 'system' });

    await expect(
      withTenant(tenant.id, async (client) => client.query('TRUNCATE TABLE events')),
    ).rejects.toThrow(/append-only/);
  });

  it('allows reading events under tenant context', async () => {
    const tenant = await createTestTenant();
    await appendEvent(tenant.id, { eventType: 'a', actor: 'system' });
    await appendEvent(tenant.id, { eventType: 'b', actor: 'system' });
    await appendEvent(tenant.id, { eventType: 'c', actor: 'system' });

    const result = await withTenant(tenant.id, async (client) =>
      client.query<{ count: string }>('SELECT count(*) AS count FROM events'),
    );
    expect(Number.parseInt(result.rows[0]?.count ?? '0', 10)).toBe(3);
  });
});
