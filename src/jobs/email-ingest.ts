// Email ingestion pipeline. Takes inbound emails fetched from a vendor
// (currently Gmail) and lands them as customer + conversation + message
// rows, dedupe-safe under concurrent runs.
//
// Scoped per tenant. Token refresh and the actual fetcher are
// dependency-injected; this module is the "what to do with messages"
// glue, not the "how to fetch them" glue.

import type {
  InboundEmailFetcher,
  InboundEmailMessage,
} from '../adapters/email/inbound-interface.js';
import type { Customer, TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import {
  type Conversation,
  createConversation,
  findConversationByExternalThread,
} from '../persistence/conversations.js';
import { findOrCreateCustomerByEmail } from '../persistence/customer-emails.js';
import { insertInboundEmail } from '../persistence/messages.js';
import {
  getPollingState,
  recordPollingFailure,
  recordPollingSuccess,
} from '../persistence/tenant-polling-state.js';

export interface IngestEmailResult {
  readonly fetched: number;
  readonly inserted: number;
  readonly duplicates: number;
  readonly customersCreated: number;
  readonly conversationsCreated: number;
  readonly nextCursor: string;
  readonly hasMore: boolean;
}

export interface IngestEmailArgs {
  readonly tenantId: TenantId;
  readonly fetcher: InboundEmailFetcher;
  readonly limit?: number;
}

const VENDOR_TO_CHANNEL = 'gmail_inbound';

export async function ingestEmail(args: IngestEmailArgs): Promise<IngestEmailResult> {
  const { tenantId, fetcher } = args;
  const previousState = await getPollingState(tenantId, fetcher.vendor, VENDOR_TO_CHANNEL);

  let result: Awaited<ReturnType<typeof fetcher.fetch>>;
  try {
    result = await fetcher.fetch({
      tenantId,
      cursor: previousState?.cursor ?? null,
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await recordPollingFailure(tenantId, fetcher.vendor, VENDOR_TO_CHANNEL, msg);
    throw err;
  }

  let inserted = 0;
  let duplicates = 0;
  let customersCreated = 0;
  let conversationsCreated = 0;

  for (const msg of result.messages) {
    const outcome = await ingestOne(tenantId, fetcher.vendor, msg);
    if (outcome.duplicate) duplicates += 1;
    else inserted += 1;
    if (outcome.customerCreated) customersCreated += 1;
    if (outcome.conversationCreated) conversationsCreated += 1;
  }

  await recordPollingSuccess(tenantId, fetcher.vendor, VENDOR_TO_CHANNEL, result.nextCursor);

  return {
    fetched: result.messages.length,
    inserted,
    duplicates,
    customersCreated,
    conversationsCreated,
    nextCursor: result.nextCursor,
    hasMore: result.hasMore,
  };
}

interface IngestOneOutcome {
  readonly duplicate: boolean;
  readonly customerCreated: boolean;
  readonly conversationCreated: boolean;
}

async function ingestOne(
  tenantId: TenantId,
  vendor: string,
  msg: InboundEmailMessage,
): Promise<IngestOneOutcome> {
  // 1. Find or create customer by from-address.
  const displayNameHint = parseDisplayName(msg.from);
  const { customer, created: customerCreated } = await findOrCreateCustomerByEmail(
    tenantId,
    msg.fromAddress,
    displayNameHint,
  );

  // 2. Find or create conversation by (vendor, externalThreadId).
  const { conversation, conversationCreated } = await findOrCreateConversationByThread(
    tenantId,
    customer.id,
    vendor,
    msg.externalThreadId,
  );

  // 3. Insert message; rely on the unique index for dedup.
  const inserted = await insertInboundEmail(tenantId, {
    conversationId: conversation.id,
    customerId: customer.id,
    externalId: msg.externalId,
    externalVendor: vendor,
    subject: msg.subject || null,
    bodyText: msg.bodyText,
    bodyHtml: msg.bodyHtml,
    inReplyToExternalId: msg.inReplyToExternalId,
    receivedAt: msg.receivedAt,
  });

  if (!inserted) {
    // Duplicate. The customer/conversation rows we may have created in
    // steps 1-2 stay; that's fine because find-or-create is idempotent
    // on subsequent calls.
    logger.debug({ tenantId, vendor, externalId: msg.externalId }, 'duplicate inbound email');
    return { duplicate: true, customerCreated, conversationCreated };
  }
  return { duplicate: false, customerCreated, conversationCreated };
}

async function findOrCreateConversationByThread(
  tenantId: TenantId,
  customerId: Customer['id'],
  vendor: string,
  externalThreadId: string,
): Promise<{ conversation: Conversation; conversationCreated: boolean }> {
  const existing = await findConversationByExternalThread(tenantId, vendor, externalThreadId);
  if (existing) return { conversation: existing, conversationCreated: false };
  const conversation = await createConversation(tenantId, {
    customerId,
    externalThreadId,
    externalThreadVendor: vendor,
  });
  return { conversation, conversationCreated: true };
}

function parseDisplayName(rfc5322: string): string | null {
  // "Bob Customer <bob@example.com>" → "Bob Customer"
  const match = rfc5322.match(/^"?([^"<]+?)"?\s*</);
  if (match?.[1]) return match[1].trim();
  return null;
}
