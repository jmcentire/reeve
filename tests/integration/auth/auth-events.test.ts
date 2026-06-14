// auth_events is the append-only audit log for auth-flow actions. The same
// immutability guarantees as the regular events table apply.

import { afterAll, describe, expect, it } from 'vitest';
import { appendAuthEvent } from '../../../src/persistence/auth-events.js';
import { closeAuthPool, getAuthPool } from '../../../src/persistence/auth-pool.js';
import { closeAllPools } from '../_helpers/db-test-fixtures.js';

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

describe('auth_events append-only invariant', () => {
  it('allows INSERT', async () => {
    await appendAuthEvent({
      eventType: 'magic_link_issued',
      actor: 'system',
      email: 'someone@example.invalid',
      payload: { purpose: 'login' },
    });
    // No exception = pass.
  });

  it('rejects UPDATE because the auth role has no mutation grant', async () => {
    await appendAuthEvent({ eventType: 'will_not_update', actor: 'system' });
    const pool = getAuthPool();
    await expect(
      pool.query(
        `UPDATE auth_events SET event_type = 'mutated' WHERE event_type = 'will_not_update'`,
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('rejects DELETE because the auth role has no mutation grant', async () => {
    await appendAuthEvent({ eventType: 'will_not_delete', actor: 'system' });
    const pool = getAuthPool();
    await expect(
      pool.query(`DELETE FROM auth_events WHERE event_type = 'will_not_delete'`),
    ).rejects.toThrow(/permission denied/);
  });

  it('rejects TRUNCATE because the auth role has no mutation grant', async () => {
    await appendAuthEvent({ eventType: 'will_not_truncate', actor: 'system' });
    const pool = getAuthPool();
    await expect(pool.query('TRUNCATE TABLE auth_events')).rejects.toThrow(/permission denied/);
  });
});
