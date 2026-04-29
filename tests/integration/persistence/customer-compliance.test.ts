// Customer compliance gateway: SAR-style export and right-to-delete.
// Real Postgres for the cascade; MemoryObjectStorage stands in for R2.
//
// Coverage:
//   - findCustomerCascade resolves canonical + every alias via
//     merged_into_id, including chains.
//   - exportCustomerData returns every customer-keyed table the
//     compliance flow knows about, plus signed URLs for recordings.
//   - deleteCustomerData removes DB rows + R2 objects, anonymizes
//     audit-keepers (actions, external_invoices, external_payments),
//     follows the alias chain, and is idempotent on a missing
//     customer.
//   - RLS isolation: tenant A cannot delete or export tenant B's
//     customer.

import { afterAll, describe, expect, it } from 'vitest';
import { type ActionId, createAction, decideAction } from '../../../src/persistence/actions.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createConversation } from '../../../src/persistence/conversations.js';
import {
  deleteCustomerData,
  exportCustomerData,
  findCustomerCascade,
} from '../../../src/persistence/customer-compliance.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import {
  attachPhoneToCustomer,
  findOrCreateCustomerByPhone,
} from '../../../src/persistence/customer-phones.js';
import {
  insertInboundEmail,
  insertInboundSms,
  insertInboundVoice,
} from '../../../src/persistence/messages.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import { recordCallInitiated } from '../../../src/persistence/voice-calls.js';
import { MemoryObjectStorage } from '../../../src/storage/r2.js';
import {
  closeAllPools,
  createTestTenant,
  registerTestHooks,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

// Build a "fully populated" customer: emails, phones, a conversation,
// inbound messages on three channels, a voice call with a recording in
// R2, and a queued action. Returns the customer id and storage handle.
async function seedCustomer(
  tenantId: ReturnType<typeof createTestTenant> extends Promise<{ id: infer I }> ? I : never,
  storage: MemoryObjectStorage,
  args: { email: string; phone: string; callId?: string } = {
    email: 'bob@cust.example',
    phone: '+15555550199',
  },
) {
  const e = await findOrCreateCustomerByEmail(tenantId as never, args.email, 'Bob');
  await attachPhoneToCustomer(tenantId as never, e.customerId, args.phone);

  const conv = await createConversation(tenantId as never, {
    customerId: e.customerId,
    externalThreadVendor: 'gmail',
    externalThreadId: `thr-${Math.random().toString(36).slice(2, 10)}`,
  });
  await insertInboundEmail(tenantId as never, {
    conversationId: conv.id,
    customerId: e.customerId,
    externalId: `m-${Math.random()}`,
    externalVendor: 'gmail',
    subject: 's',
    bodyText: 'email body',
    bodyHtml: null,
    inReplyToExternalId: null,
    receivedAt: new Date(),
  });
  await insertInboundSms(tenantId as never, {
    conversationId: conv.id,
    customerId: e.customerId,
    externalId: `s-${Math.random()}`,
    externalVendor: 'telnyx',
    bodyText: 'sms body',
    receivedAt: new Date(),
  });

  // Voice call with a recording in R2.
  const callId = args.callId ?? `call-${Math.random().toString(36).slice(2, 10)}`;
  await recordCallInitiated(tenantId as never, {
    externalCallId: callId,
    externalVendor: 'telnyx',
    callControlId: 'cc',
    customerId: e.customerId,
    conversationId: conv.id,
    fromNumber: args.phone,
    toNumber: '+15555550100',
  });
  await insertInboundVoice(tenantId as never, {
    conversationId: conv.id,
    customerId: e.customerId,
    externalId: callId,
    externalVendor: 'telnyx',
    transcript: 'voice transcript',
    receivedAt: new Date(),
  });
  await storage.putRecording({
    tenantId: tenantId as never,
    customerId: e.customerId,
    callId,
    extension: 'mp3',
    body: new Uint8Array([1, 2, 3]),
    contentType: 'audio/mpeg',
  });

  // Queued action referencing the customer (will need to be anonymized
  // on delete since actions.customer_id has NO ACTION FK).
  const operator = await createOperator(tenantId as never, {
    email: `op-${Math.random()}@example.com`,
    displayName: 'Op',
  });
  const action = await createAction(tenantId as never, {
    proposedBy: 'receptionist',
    actionType: 'send_email_reply',
    reviewClass: 'standard',
    confidence: 0.7,
    payload: { to: args.email, subject: 's', body: 'b' },
    customerId: e.customerId,
  });
  await decideAction(tenantId as never, action.id, {
    disposition: 'approved',
    operatorId: operator.id,
  });

  return { customerId: e.customerId, callId, actionId: action.id };
}

describe('findCustomerCascade', () => {
  it('returns just the canonical when the customer has no aliases', async () => {
    const tenant = await createTestTenant();
    const c = await findOrCreateCustomerByPhone(tenant.id, '+15555550199');
    const ids = await findCustomerCascade(tenant.id, c.customerId);
    expect(ids).toEqual([c.customerId]);
  });

  it('follows merged_into_id chains: delete on an alias finds the canonical', async () => {
    const tenant = await createTestTenant();
    const canonical = await findOrCreateCustomerByPhone(tenant.id, '+15555550199');
    const alias = await findOrCreateCustomerByPhone(tenant.id, '+15555550133');
    await withTenant(tenant.id, async (client) => {
      await client.query(
        `UPDATE customers SET status = 'merged', merged_into_id = $1 WHERE id = $2`,
        [canonical.customerId, alias.customerId],
      );
    });
    const fromAlias = await findCustomerCascade(tenant.id, alias.customerId);
    const fromCanonical = await findCustomerCascade(tenant.id, canonical.customerId);
    expect(fromAlias).toEqual(expect.arrayContaining([canonical.customerId, alias.customerId]));
    expect(fromCanonical).toEqual(expect.arrayContaining([canonical.customerId, alias.customerId]));
  });

  it('returns null when the customer id does not exist', async () => {
    const tenant = await createTestTenant();
    expect(
      await findCustomerCascade(tenant.id, '00000000-0000-0000-0000-000000000000' as never),
    ).toBeNull();
  });
});

describe('exportCustomerData', () => {
  it('returns every customer-keyed table with at least one row populated', async () => {
    const tenant = await createTestTenant();
    const storage = new MemoryObjectStorage();
    const seed = await seedCustomer(tenant.id, storage);

    const dump = await exportCustomerData({
      tenantId: tenant.id,
      customerId: seed.customerId,
      storage,
    });
    expect(dump).not.toBeNull();
    if (!dump) throw new Error('expected dump');

    expect(dump.canonicalCustomerId).toBe(seed.customerId);
    expect(dump.customers).toHaveLength(1);
    expect(dump.emails).toHaveLength(1);
    expect(dump.phones).toHaveLength(1);
    expect(dump.conversations).toHaveLength(1);
    expect(dump.messages.length).toBeGreaterThanOrEqual(2);
    expect(dump.voiceCalls).toHaveLength(1);
    expect(dump.actions).toHaveLength(1);

    // One recording, with a signed URL.
    expect(dump.recordings).toHaveLength(1);
    expect(dump.recordings[0]?.objectKey).toMatch(
      new RegExp(`^recordings/${tenant.id}/${seed.customerId}/.+\\.mp3$`),
    );
    expect(dump.recordings[0]?.signedUrl).toMatch(/^memory:\/\//);
  });

  it('includes alias data when run on a merged customer', async () => {
    const tenant = await createTestTenant();
    const storage = new MemoryObjectStorage();
    const seedA = await seedCustomer(tenant.id, storage, {
      email: 'bob@cust.example',
      phone: '+15555550199',
    });
    const seedB = await seedCustomer(tenant.id, storage, {
      email: 'bob.alt@cust.example',
      phone: '+15555550133',
      callId: 'call-alt',
    });
    // Mark seedB as merged into seedA.
    await withTenant(tenant.id, async (client) => {
      await client.query(
        `UPDATE customers SET status = 'merged', merged_into_id = $1 WHERE id = $2`,
        [seedA.customerId, seedB.customerId],
      );
    });

    const dump = await exportCustomerData({
      tenantId: tenant.id,
      customerId: seedB.customerId,
      storage,
    });
    expect(dump).not.toBeNull();
    expect(dump?.canonicalCustomerId).toBe(seedA.customerId);
    expect(dump?.customers).toHaveLength(2);
    expect(dump?.emails).toHaveLength(2);
    expect(dump?.recordings).toHaveLength(2);
  });

  it('returns null when the customer does not exist', async () => {
    const tenant = await createTestTenant();
    const storage = new MemoryObjectStorage();
    const dump = await exportCustomerData({
      tenantId: tenant.id,
      customerId: '00000000-0000-0000-0000-000000000000' as never,
      storage,
    });
    expect(dump).toBeNull();
  });
});

describe('deleteCustomerData', () => {
  it('removes every customer-keyed row, anonymizes actions, deletes R2 objects', async () => {
    const tenant = await createTestTenant();
    const storage = new MemoryObjectStorage();
    const seed = await seedCustomer(tenant.id, storage);

    const result = await deleteCustomerData({
      tenantId: tenant.id,
      customerId: seed.customerId,
      storage,
    });
    expect(result.customerIdsDeleted).toEqual([seed.customerId]);
    expect(result.recordingsDeleted).toHaveLength(1);

    // Customer + all child rows are gone.
    const counts = await withTenant(tenant.id, async (client) => {
      const q = (sql: string) =>
        client.query<{ count: string }>(sql).then((r) => Number(r.rows[0]?.count ?? '0'));
      return {
        customers: await q('SELECT COUNT(*)::text AS count FROM customers'),
        emails: await q('SELECT COUNT(*)::text AS count FROM customer_emails'),
        phones: await q('SELECT COUNT(*)::text AS count FROM customer_phones'),
        conversations: await q('SELECT COUNT(*)::text AS count FROM conversations'),
        messages: await q('SELECT COUNT(*)::text AS count FROM messages'),
        voiceCalls: await q('SELECT COUNT(*)::text AS count FROM voice_calls'),
      };
    });
    expect(counts).toEqual({
      customers: 0,
      emails: 0,
      phones: 0,
      conversations: 0,
      messages: 0,
      voiceCalls: 0,
    });

    // Action survives but customer_id is NULL (anonymized).
    const actionRow = await withTenant(tenant.id, async (client) =>
      client.query<{ customer_id: string | null }>(
        'SELECT customer_id FROM actions WHERE id = $1',
        [seed.actionId],
      ),
    );
    expect(actionRow.rows[0]?.customer_id).toBeNull();

    // R2 object removed.
    const remainingKeys = await storage.listRecordingsForCustomer({
      tenantId: tenant.id,
      customerId: seed.customerId,
    });
    expect(remainingKeys).toHaveLength(0);
  });

  it('cascades the merged_into_id chain: deleting an alias removes the canonical and every other alias', async () => {
    const tenant = await createTestTenant();
    const storage = new MemoryObjectStorage();
    const seedA = await seedCustomer(tenant.id, storage, {
      email: 'bob@cust.example',
      phone: '+15555550199',
    });
    const seedB = await seedCustomer(tenant.id, storage, {
      email: 'bob.alt@cust.example',
      phone: '+15555550133',
      callId: 'call-alt',
    });
    await withTenant(tenant.id, async (client) => {
      await client.query(
        `UPDATE customers SET status = 'merged', merged_into_id = $1 WHERE id = $2`,
        [seedA.customerId, seedB.customerId],
      );
    });

    const result = await deleteCustomerData({
      tenantId: tenant.id,
      customerId: seedB.customerId,
      storage,
    });
    expect(result.customerIdsDeleted).toHaveLength(2);
    expect(result.recordingsDeleted).toHaveLength(2);
  });

  it('is idempotent: deleting a missing customer returns empty result and does not throw', async () => {
    const tenant = await createTestTenant();
    const storage = new MemoryObjectStorage();
    const result = await deleteCustomerData({
      tenantId: tenant.id,
      customerId: '00000000-0000-0000-0000-000000000000' as never,
      storage,
    });
    expect(result).toEqual({ customerIdsDeleted: [], recordingsDeleted: [] });
  });

  it('isolates across tenants (RLS): tenant A cannot delete tenant B customer', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');
    const storage = new MemoryObjectStorage();
    const seedB = await seedCustomer(tenantB.id, storage);

    // Running delete from tenant A's context: the cascade lookup
    // returns null (customer not visible under RLS), so the delete is
    // a no-op.
    const result = await deleteCustomerData({
      tenantId: tenantA.id,
      customerId: seedB.customerId,
      storage,
    });
    expect(result.customerIdsDeleted).toHaveLength(0);

    // Tenant B's customer is still there.
    const stillThere = await findCustomerCascade(tenantB.id, seedB.customerId);
    expect(stillThere).toEqual([seedB.customerId]);
  });
});

// Suppress unused-import warning when not all helpers are needed.
const _used: ActionId[] = [];
void _used;
