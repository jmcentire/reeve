// Morning-summary cycle integration tests. Real Postgres, in-memory
// EmailSender. The cycle is timezone-aware; we pin "now" to make the
// predicate deterministic.

import { afterAll, describe, expect, it } from 'vitest';
import { MemoryEmailSender } from '../../../src/adapters/email/memory.js';
import { runMorningSummaryCycle } from '../../../src/jobs/morning-summary.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { createConversation } from '../../../src/persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { insertInboundEmail } from '../../../src/persistence/messages.js';
import {
  hasSummaryForLocalDate,
  recordMorningSummary,
} from '../../../src/persistence/morning-summaries.js';
import { listChatTurns } from '../../../src/persistence/operator-chat.js';
import { createOperator } from '../../../src/persistence/operators.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import { mustBeDefined } from '../../_helpers/assertions.js';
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

const SENDER = 'Reeve <hello@reeve.tools>';

describe('runMorningSummaryCycle', () => {
  it('skips a tenant whose local time is before 6 AM', async () => {
    const tenant = await createTestTenant('early');
    await createOperator(tenant.id, {
      email: 'early@example.com',
      displayName: 'Early Op',
      status: 'active',
    });
    const emailSender = new MemoryEmailSender();
    // 2026-04-29T08:00:00Z = 03:00 in America/Chicago.
    const now = new Date('2026-04-29T08:00:00Z');
    await runMorningSummaryCycle({ emailSender, senderAddress: SENDER, now });

    expect(emailSender.findLastTo('early@example.com')).toBeUndefined();
    expect(await hasSummaryForLocalDate(tenant.id, '2026-04-29')).toBe(false);
  });

  it('sends a summary to the operator and appends a chat turn at local 6 AM', async () => {
    const tenant = await createTestTenant('ontime');
    const operator = await createOperator(tenant.id, {
      email: 'ontime@example.com',
      displayName: 'Mary',
      status: 'active',
    });
    // Seed activity so the metrics aren't all zero.
    const customer = await findOrCreateCustomerByEmail(
      tenant.id,
      'bob@cust.example',
      'Bob Customer',
    );
    const conv = await createConversation(tenant.id, {
      customerId: customer.customerId,
      externalThreadId: 'thr-summary',
      externalThreadVendor: 'google',
    });
    // Now is 2026-04-29T12:30:00Z = 07:30 America/Chicago. Yesterday's
    // window started ~24h before. Insert a message inside that window.
    const now = new Date('2026-04-29T12:30:00Z');
    await insertInboundEmail(tenant.id, {
      conversationId: conv.id,
      customerId: customer.customerId,
      externalId: 'summary-1',
      externalVendor: 'google',
      subject: 'Need a plumber',
      bodyText: 'Sink is leaking.',
      bodyHtml: null,
      inReplyToExternalId: null,
      receivedAt: new Date('2026-04-28T18:00:00Z'),
    });

    const emailSender = new MemoryEmailSender();
    const result = await runMorningSummaryCycle({ emailSender, senderAddress: SENDER, now });
    expect(result.errors).toEqual([]);

    // Email was sent to the operator.
    const sent = mustBeDefined(emailSender.findLastTo('ontime@example.com'));
    expect(sent.subject).toContain('morning summary');
    expect(sent.text).toContain('Mary');
    expect(sent.text).toContain('1 new customer message');

    // Audit row exists for today's local date.
    expect(await hasSummaryForLocalDate(tenant.id, '2026-04-29')).toBe(true);

    // Chat turn appended for the operator.
    const turns = await listChatTurns(tenant.id, operator.id, { direction: 'desc' });
    expect(turns[0]).toMatchObject({ role: 'system' });
    expect(turns[0]?.content).toContain('Mary');
  });

  it('does not re-send if a summary has already been recorded for today', async () => {
    const tenant = await createTestTenant('idem');
    await createOperator(tenant.id, {
      email: 'idem@example.com',
      displayName: 'Idem Op',
      status: 'active',
    });
    const now = new Date('2026-04-29T12:30:00Z'); // 07:30 Chicago
    // Pre-record today's summary so the cycle should skip.
    await recordMorningSummary(tenant.id, {
      localDate: '2026-04-29',
      bodyText: 'pre-existing',
      sentToEmail: 'idem@example.com',
      chatTurnId: null,
      metrics: {},
    });
    const emailSender = new MemoryEmailSender();
    await runMorningSummaryCycle({ emailSender, senderAddress: SENDER, now });
    expect(emailSender.findLastTo('idem@example.com')).toBeUndefined();
  });

  it('still records the summary when email delivery fails (chat is canonical)', async () => {
    const tenant = await createTestTenant('failmail');
    const operator = await createOperator(tenant.id, {
      email: 'fail@example.com',
      displayName: 'Fail Op',
      status: 'active',
    });
    const now = new Date('2026-04-29T12:30:00Z');
    const failingSender: import('../../../src/adapters/email/interface.js').EmailSender = {
      send: async () => {
        throw new Error('SMTP down');
      },
    };
    await runMorningSummaryCycle({
      emailSender: failingSender,
      senderAddress: SENDER,
      now,
    });

    // Audit row exists with sentToEmail null since the send failed.
    const turns = await listChatTurns(tenant.id, operator.id);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.role).toBe('system');
    expect(await hasSummaryForLocalDate(tenant.id, '2026-04-29')).toBe(true);
  });

  it('skips a tenant with no active operators', async () => {
    const tenant = await createTestTenant('noop');
    // No operator created.
    const emailSender = new MemoryEmailSender();
    const now = new Date('2026-04-29T12:30:00Z');
    await runMorningSummaryCycle({ emailSender, senderAddress: SENDER, now });
    expect(await hasSummaryForLocalDate(tenant.id, '2026-04-29')).toBe(false);
  });

  it('uses the tenant’s timezone, not the server’s, for the local-date predicate', async () => {
    const tenant = await createTestTenant('tokyo');
    // Manually update the tenant timezone in tenant context
    // (createTestTenant uses Chicago default).
    await withTenant(tenant.id, async (client) => {
      await client.query(`UPDATE tenants SET timezone = 'Asia/Tokyo' WHERE id = $1`, [tenant.id]);
    });
    await createOperator(tenant.id, {
      email: 'tokyo@example.com',
      displayName: 'Tokyo Op',
      status: 'active',
    });
    // 2026-04-30T00:00:00Z = 09:00 Tokyo on 2026-04-30 (well past 6 AM).
    const now = new Date('2026-04-30T00:00:00Z');
    const emailSender = new MemoryEmailSender();
    await runMorningSummaryCycle({ emailSender, senderAddress: SENDER, now });

    expect(emailSender.findLastTo('tokyo@example.com')).toBeDefined();
    // The summary covers Tokyo's local date, not the server's UTC date.
    expect(await hasSummaryForLocalDate(tenant.id, '2026-04-30')).toBe(true);
  });
});
