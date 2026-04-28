// Message persistence. Inbound emails dedupe on (tenant, vendor, external_id).
// The unique index on those columns means concurrent ingestion of the same
// vendor message doesn't duplicate; the second insert hits a no-op upsert.

import type { CustomerId, TenantId } from '../domain/types.js';
import type { ConversationId } from './conversations.js';
import { withTenant } from './tenant-context.js';

declare const messageBrand: unique symbol;
export type MessageId = string & { readonly [messageBrand]: 'MessageId' };
export const messageId = (s: string): MessageId => s as MessageId;

export interface Message {
  readonly id: MessageId;
  readonly tenantId: TenantId;
  readonly conversationId: ConversationId;
  readonly customerId: CustomerId;
  readonly direction: 'inbound' | 'outbound';
  readonly channel: 'sms' | 'voice' | 'email' | 'web' | 'system';
  readonly body: string | null;
  readonly bodyHtml: string | null;
  readonly subject: string | null;
  readonly externalId: string | null;
  readonly externalVendor: string | null;
  readonly inReplyToExternalId: string | null;
  readonly receivedAt: Date | null;
  readonly createdAt: Date;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly conversation_id: string;
  readonly customer_id: string;
  readonly direction: 'inbound' | 'outbound';
  readonly channel: Message['channel'];
  readonly body: string | null;
  readonly body_html: string | null;
  readonly subject: string | null;
  readonly external_id: string | null;
  readonly external_vendor: string | null;
  readonly in_reply_to_external_id: string | null;
  readonly received_at: Date | null;
  readonly created_at: Date;
}

function rowToMessage(row: Row): Message {
  return {
    id: messageId(row.id),
    tenantId: row.tenant_id as TenantId,
    conversationId: row.conversation_id as ConversationId,
    customerId: row.customer_id as CustomerId,
    direction: row.direction,
    channel: row.channel,
    body: row.body,
    bodyHtml: row.body_html,
    subject: row.subject,
    externalId: row.external_id,
    externalVendor: row.external_vendor,
    inReplyToExternalId: row.in_reply_to_external_id,
    receivedAt: row.received_at,
    createdAt: row.created_at,
  };
}

export interface InsertInboundEmailArgs {
  readonly conversationId: ConversationId;
  readonly customerId: CustomerId;
  readonly externalId: string;
  readonly externalVendor: string;
  readonly subject: string | null;
  readonly bodyText: string | null;
  readonly bodyHtml: string | null;
  readonly inReplyToExternalId: string | null;
  readonly receivedAt: Date;
}

// Inserts a new inbound email message. Returns null if a message with the
// same (tenant, vendor, external_id) already exists — duplicate ingest.
export async function insertInboundEmail(
  tenantId: TenantId,
  args: InsertInboundEmailArgs,
): Promise<Message | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO messages
          (tenant_id, conversation_id, customer_id, direction, channel,
           body, body_html, subject, external_id, external_vendor,
           in_reply_to_external_id, received_at)
       VALUES ($1, $2, $3, 'inbound', 'email',
               $4, $5, $6, $7, $8,
               $9, $10)
       ON CONFLICT (tenant_id, external_vendor, external_id)
         WHERE external_id IS NOT NULL DO NOTHING
       RETURNING id, tenant_id, conversation_id, customer_id, direction, channel,
                 body, body_html, subject, external_id, external_vendor,
                 in_reply_to_external_id, received_at, created_at`,
      [
        tenantId,
        args.conversationId,
        args.customerId,
        args.bodyText,
        args.bodyHtml,
        args.subject,
        args.externalId,
        args.externalVendor,
        args.inReplyToExternalId,
        args.receivedAt,
      ],
    );
    const row = result.rows[0];
    return row ? rowToMessage(row) : null;
  });
}
