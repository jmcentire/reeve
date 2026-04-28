// End-to-end ingestion pipeline test. Uses an in-memory inbound fetcher
// so the test controls exactly which "incoming" messages are presented;
// the rest of the pipeline (customer dedup, conversation thread reuse,
// message dedup) runs against real Postgres.

import { afterAll, describe, expect, it } from 'vitest';
import type {
  FetchInboundArgs,
  FetchInboundResult,
  InboundEmailFetcher,
  InboundEmailMessage,
} from '../../../src/adapters/email/inbound-interface.js';
import { ingestEmail } from '../../../src/jobs/email-ingest.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findCustomerByEmail } from '../../../src/persistence/customer-emails.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import { getPollingState } from '../../../src/persistence/tenant-polling-state.js';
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

class StaticFetcher implements InboundEmailFetcher {
  readonly vendor = 'google';
  fetchCalls = 0;
  constructor(
    private readonly batches: readonly {
      messages: readonly InboundEmailMessage[];
      nextCursor: string;
    }[],
  ) {}
  async fetch(_args: FetchInboundArgs): Promise<FetchInboundResult> {
    const batch = this.batches[Math.min(this.fetchCalls, this.batches.length - 1)];
    this.fetchCalls += 1;
    if (!batch) return { messages: [], nextCursor: '0', hasMore: false };
    return { messages: batch.messages, nextCursor: batch.nextCursor, hasMore: false };
  }
}

function buildInboundMessage(args: {
  externalId: string;
  externalThreadId: string;
  fromAddress: string;
  fromDisplay: string;
  subject?: string;
  bodyText?: string;
  receivedAt?: Date;
  inReplyTo?: string;
}): InboundEmailMessage {
  return {
    externalId: args.externalId,
    externalThreadId: args.externalThreadId,
    from: `${args.fromDisplay} <${args.fromAddress}>`,
    fromAddress: args.fromAddress.toLowerCase(),
    to: ['operator@example.com'],
    subject: args.subject ?? 'Test',
    bodyText: args.bodyText ?? null,
    bodyHtml: null,
    receivedAt: args.receivedAt ?? new Date(),
    inReplyToExternalId: args.inReplyTo ?? null,
    raw: {},
  };
}

async function countMessages(
  tenantId: ReturnType<typeof createTestTenant> extends Promise<{ id: infer I }> ? I : never,
): Promise<number> {
  return withTenant(tenantId as never, async (client) => {
    const r = await client.query<{ c: string }>('SELECT count(*) AS c FROM messages');
    return Number.parseInt(r.rows[0]?.c ?? '0', 10);
  });
}

describe('ingestEmail', () => {
  it('ingests a single new message: creates customer, conversation, and message', async () => {
    const tenant = await createTestTenant();
    const msg = buildInboundMessage({
      externalId: 'msg-1',
      externalThreadId: 'thr-1',
      fromAddress: 'bob@customer.example',
      fromDisplay: 'Bob Customer',
      subject: 'Need help with my sink',
      bodyText: 'Leak under the sink.',
    });
    const fetcher = new StaticFetcher([{ messages: [msg], nextCursor: '1700000100' }]);

    const result = await ingestEmail({ tenantId: tenant.id, fetcher });

    expect(result.fetched).toBe(1);
    expect(result.inserted).toBe(1);
    expect(result.duplicates).toBe(0);
    expect(result.customersCreated).toBe(1);
    expect(result.conversationsCreated).toBe(1);
    expect(result.nextCursor).toBe('1700000100');

    const customer = mustBeDefined(await findCustomerByEmail(tenant.id, 'bob@customer.example'));
    expect(customer.email).toBe('bob@customer.example');

    const polling = mustBeDefined(await getPollingState(tenant.id, 'google', 'gmail_inbound'));
    expect(polling.cursor).toBe('1700000100');
    expect(polling.consecutiveErrors).toBe(0);
  });

  it('reuses customer + conversation across multiple messages from the same sender + thread', async () => {
    const tenant = await createTestTenant();
    const msgs = [
      buildInboundMessage({
        externalId: 'msg-A',
        externalThreadId: 'thr-X',
        fromAddress: 'alice@customer.example',
        fromDisplay: 'Alice',
      }),
      buildInboundMessage({
        externalId: 'msg-B',
        externalThreadId: 'thr-X',
        fromAddress: 'alice@customer.example',
        fromDisplay: 'Alice',
        inReplyTo: '<msg-A@gmail.com>',
      }),
    ];
    const fetcher = new StaticFetcher([{ messages: msgs, nextCursor: 'C' }]);
    const result = await ingestEmail({ tenantId: tenant.id, fetcher });
    expect(result.inserted).toBe(2);
    expect(result.customersCreated).toBe(1);
    expect(result.conversationsCreated).toBe(1);
  });

  it('dedupes the same external_id across runs (re-poll is idempotent)', async () => {
    const tenant = await createTestTenant();
    const msg = buildInboundMessage({
      externalId: 'msg-dup',
      externalThreadId: 'thr-Y',
      fromAddress: 'dedup@customer.example',
      fromDisplay: 'Dedup',
    });
    const fetcher1 = new StaticFetcher([{ messages: [msg], nextCursor: '100' }]);
    const fetcher2 = new StaticFetcher([{ messages: [msg], nextCursor: '200' }]);

    const r1 = await ingestEmail({ tenantId: tenant.id, fetcher: fetcher1 });
    const r2 = await ingestEmail({ tenantId: tenant.id, fetcher: fetcher2 });

    expect(r1.inserted).toBe(1);
    expect(r2.inserted).toBe(0);
    expect(r2.duplicates).toBe(1);
    // Cursor advances even when duplicates are detected.
    const polling = mustBeDefined(await getPollingState(tenant.id, 'google', 'gmail_inbound'));
    expect(polling.cursor).toBe('200');
  });

  it('passes the previous cursor on subsequent calls', async () => {
    const tenant = await createTestTenant();
    const fetcher = new (class extends StaticFetcher {
      lastCursor: string | null | undefined;
      override async fetch(args: FetchInboundArgs): Promise<FetchInboundResult> {
        this.lastCursor = args.cursor;
        return super.fetch(args);
      }
    })([
      { messages: [], nextCursor: 'A' },
      { messages: [], nextCursor: 'B' },
    ]);
    await ingestEmail({ tenantId: tenant.id, fetcher });
    expect(fetcher.lastCursor).toBeFalsy(); // no prior state
    await ingestEmail({ tenantId: tenant.id, fetcher });
    expect(fetcher.lastCursor).toBe('A'); // previous run's nextCursor
  });

  it('records polling failure when the fetcher throws', async () => {
    const tenant = await createTestTenant();
    const fetcher: InboundEmailFetcher = {
      vendor: 'google',
      fetch: async () => {
        throw new Error('gmail boom');
      },
    };
    await expect(ingestEmail({ tenantId: tenant.id, fetcher })).rejects.toThrow(/gmail boom/);
    const polling = mustBeDefined(await getPollingState(tenant.id, 'google', 'gmail_inbound'));
    expect(polling.consecutiveErrors).toBe(1);
    expect(polling.lastError).toMatch(/gmail boom/);
  });

  it('isolates ingestion across tenants', async () => {
    const tenantA = await createTestTenant('A');
    const tenantB = await createTestTenant('B');
    const fetcherA = new StaticFetcher([
      {
        messages: [
          buildInboundMessage({
            externalId: 'A-1',
            externalThreadId: 'thrA',
            fromAddress: 'shared@customer.example',
            fromDisplay: 'Shared Customer',
          }),
        ],
        nextCursor: 'A',
      },
    ]);
    const fetcherB = new StaticFetcher([
      {
        messages: [
          buildInboundMessage({
            externalId: 'B-1',
            externalThreadId: 'thrB',
            fromAddress: 'shared@customer.example',
            fromDisplay: 'Shared Customer',
          }),
        ],
        nextCursor: 'B',
      },
    ]);
    await ingestEmail({ tenantId: tenantA.id, fetcher: fetcherA });
    await ingestEmail({ tenantId: tenantB.id, fetcher: fetcherB });

    expect(await countMessages(tenantA.id)).toBe(1);
    expect(await countMessages(tenantB.id)).toBe(1);
    // Two different customer rows even though the email address is the same — RLS by tenant_id.
    expect(
      mustBeDefined(await findCustomerByEmail(tenantA.id, 'shared@customer.example')).customerId,
    ).not.toBe(
      mustBeDefined(await findCustomerByEmail(tenantB.id, 'shared@customer.example')).customerId,
    );
  });
});
