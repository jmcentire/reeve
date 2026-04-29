// Inbound-SMS orchestrator integration. Real Postgres for customers,
// conversations, and messages. The orchestrator is the seam between
// the telephony adapter (which delivers a parsed InboundSmsMessage)
// and the persistence layer; nothing else should call the persistence
// helpers in production for the inbound SMS path.

import { afterAll, describe, expect, it } from 'vitest';
import type { InboundSmsMessage } from '../../../src/adapters/telephony/interface.js';
import { ingestInboundSms } from '../../../src/jobs/inbound-sms.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findConversationByExternalThread } from '../../../src/persistence/conversations.js';
import { findCustomerByPhone } from '../../../src/persistence/customer-phones.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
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

function inboundMessage(overrides: Partial<InboundSmsMessage> = {}): InboundSmsMessage {
  return {
    externalId: 'msg_in_001',
    fromNumber: '+15555550199',
    toNumber: '+15555550100',
    body: 'hi can you come Tuesday',
    receivedAt: new Date('2026-04-29T01:00:00.000Z'),
    raw: { id: 'msg_in_001' },
    ...overrides,
  };
}

describe('ingestInboundSms', () => {
  it('creates a customer + conversation + message from a fresh inbound', async () => {
    const tenant = await createTestTenant();

    const result = await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: inboundMessage(),
    });
    expect(result.kind).toBe('inserted');
    if (result.kind !== 'inserted') throw new Error('expected inserted');
    expect(result.customerCreated).toBe(true);

    // Customer is keyed by the from-number.
    const phone = await findCustomerByPhone(tenant.id, '+15555550199');
    expect(phone).not.toBeNull();

    // Conversation is keyed by (vendor, from-number).
    const conv = await findConversationByExternalThread(tenant.id, 'telnyx', '+15555550199');
    expect(conv?.customerId).toBe(phone?.customerId);

    // Message has channel=sms, direction=inbound, and the right body.
    expect(result.message.channel).toBe('sms');
    expect(result.message.direction).toBe('inbound');
    expect(result.message.body).toBe('hi can you come Tuesday');
    expect(result.message.externalVendor).toBe('telnyx');
    expect(result.message.externalId).toBe('msg_in_001');
  });

  it('reuses the same customer + conversation when the same number messages again', async () => {
    const tenant = await createTestTenant();
    const first = await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: inboundMessage({ externalId: 'msg_a', body: 'first' }),
    });
    expect(first.kind).toBe('inserted');

    const second = await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: inboundMessage({ externalId: 'msg_b', body: 'second' }),
    });
    expect(second.kind).toBe('inserted');
    if (first.kind !== 'inserted' || second.kind !== 'inserted')
      throw new Error('expected both inserted');

    expect(second.customerCreated).toBe(false);
    expect(second.message.customerId).toBe(first.message.customerId);
    expect(second.message.conversationId).toBe(first.message.conversationId);
  });

  it('returns duplicate when the same external_id arrives twice (webhook retry)', async () => {
    const tenant = await createTestTenant();
    const first = await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: inboundMessage({ externalId: 'msg_dup' }),
    });
    expect(first.kind).toBe('inserted');

    const second = await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: inboundMessage({ externalId: 'msg_dup' }),
    });
    expect(second.kind).toBe('duplicate');

    // Exactly one row in messages.
    const count = await withTenant(tenant.id, async (client) => {
      const r = await client.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM messages
          WHERE external_vendor = 'telnyx' AND external_id = 'msg_dup'`,
      );
      return Number(r.rows[0]?.count ?? '0');
    });
    expect(count).toBe(1);
  });

  it('two different from-numbers create two customers and two conversations', async () => {
    const tenant = await createTestTenant();
    const a = await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: inboundMessage({ externalId: 'a', fromNumber: '+15555550199' }),
    });
    const b = await ingestInboundSms({
      tenantId: tenant.id,
      vendor: 'telnyx',
      message: inboundMessage({ externalId: 'b', fromNumber: '+15555550133' }),
    });
    if (a.kind !== 'inserted' || b.kind !== 'inserted') throw new Error('expected both inserted');
    expect(a.message.customerId).not.toBe(b.message.customerId);
    expect(a.message.conversationId).not.toBe(b.message.conversationId);
  });

  it('isolates SMS conversations across tenants (RLS)', async () => {
    const a = await createTestTenant('A');
    const b = await createTestTenant('B');
    await ingestInboundSms({
      tenantId: a.id,
      vendor: 'telnyx',
      message: inboundMessage({ externalId: 'a-side' }),
    });

    // Tenant B does not see tenant A's customer or conversation.
    expect(await findCustomerByPhone(b.id, '+15555550199')).toBeNull();
    expect(await findConversationByExternalThread(b.id, 'telnyx', '+15555550199')).toBeNull();
  });
});
