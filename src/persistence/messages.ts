// Message persistence. Inbound emails dedupe on (tenant, vendor, external_id).
// The unique index on those columns means concurrent ingestion of the same
// vendor message doesn't duplicate; the second insert hits a no-op upsert.

import type { CustomerId, TenantId } from '../domain/types.js';
import type { ActionId } from './actions.js';
import { getAuthPool } from './auth-pool.js';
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

export interface InsertInboundSmsArgs {
  readonly conversationId: ConversationId;
  readonly customerId: CustomerId;
  readonly externalId: string;
  readonly externalVendor: string;
  readonly bodyText: string;
  readonly receivedAt: Date;
}

export interface InsertInboundVoiceArgs {
  readonly conversationId: ConversationId;
  readonly customerId: CustomerId;
  // External id is the Telnyx call session id (or transcription id)
  // — whatever stable per-call identifier the orchestrator picks.
  // Idempotent on (tenant, vendor, externalId).
  readonly externalId: string;
  readonly externalVendor: string;
  // The transcript. body_text on inbound voice messages is the
  // transcript. The recording itself lives in R2; the join goes
  // through voice_calls.message_id.
  readonly transcript: string;
  readonly receivedAt: Date;
}

// Inserts a new inbound SMS message. Returns null if a message with the
// same (tenant, vendor, external_id) already exists — duplicate ingest
// from a webhook retry. The body of an SMS is plain text (no HTML, no
// subject), so the email-shaped fields are nulled out.
export async function insertInboundSms(
  tenantId: TenantId,
  args: InsertInboundSmsArgs,
): Promise<Message | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO messages
          (tenant_id, conversation_id, customer_id, direction, channel,
           body, body_html, subject, external_id, external_vendor,
           in_reply_to_external_id, received_at)
       VALUES ($1, $2, $3, 'inbound', 'sms',
               $4, NULL, NULL, $5, $6,
               NULL, $7)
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
        args.externalId,
        args.externalVendor,
        args.receivedAt,
      ],
    );
    const row = result.rows[0];
    return row ? rowToMessage(row) : null;
  });
}

// Inserts a transcribed voicemail as a 'voice' channel message. The
// transcript lives in body; the recording lives in R2 and the join
// is captured in voice_calls.message_id.
export async function insertInboundVoice(
  tenantId: TenantId,
  args: InsertInboundVoiceArgs,
): Promise<Message | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO messages
          (tenant_id, conversation_id, customer_id, direction, channel,
           body, body_html, subject, external_id, external_vendor,
           in_reply_to_external_id, received_at)
       VALUES ($1, $2, $3, 'inbound', 'voice',
               $4, NULL, NULL, $5, $6,
               NULL, $7)
       ON CONFLICT (tenant_id, external_vendor, external_id)
         WHERE external_id IS NOT NULL DO NOTHING
       RETURNING id, tenant_id, conversation_id, customer_id, direction, channel,
                 body, body_html, subject, external_id, external_vendor,
                 in_reply_to_external_id, received_at, created_at`,
      [
        tenantId,
        args.conversationId,
        args.customerId,
        args.transcript,
        args.externalId,
        args.externalVendor,
        args.receivedAt,
      ],
    );
    const row = result.rows[0];
    return row ? rowToMessage(row) : null;
  });
}

// Set the action_id pointer on a message — used by the orchestrator to
// record "this message has been drafted, here's the action it produced."
// Idempotent on a given (message, action) pair; the unique-via-PK message
// row simply gets its action_id updated.
export interface InsertInboundWebArgs {
  readonly conversationId: ConversationId;
  readonly customerId: CustomerId;
  // Per-submission UUID. The simulacrum specifically required
  // booking submissions to be per-submission scoped, not
  // per-customer — each booking request is its own thread.
  readonly externalId: string;
  readonly externalVendor: string;
  readonly bodyText: string;
  readonly subject: string | null;
  readonly receivedAt: Date;
}

// Inserts an inbound message that arrived via reeve's own public
// web surface (e.g. a /book/:slug submission). Idempotent on
// (tenant, vendor, externalId).
export async function insertInboundWeb(
  tenantId: TenantId,
  args: InsertInboundWebArgs,
): Promise<Message | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO messages
          (tenant_id, conversation_id, customer_id, direction, channel,
           body, body_html, subject, external_id, external_vendor,
           in_reply_to_external_id, received_at)
       VALUES ($1, $2, $3, 'inbound', 'web',
               $4, NULL, $5, $6, $7,
               NULL, $8)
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
        args.subject,
        args.externalId,
        args.externalVendor,
        args.receivedAt,
      ],
    );
    const row = result.rows[0];
    return row ? rowToMessage(row) : null;
  });
}

export async function linkMessageToAction(
  tenantId: TenantId,
  messageId: MessageId,
  newActionId: ActionId,
): Promise<void> {
  await withTenant(tenantId, async (client) => {
    await client.query('UPDATE messages SET action_id = $2 WHERE id = $1', [
      messageId,
      newActionId,
    ]);
  });
}

export interface InboundMessageNeedingDraft {
  readonly id: MessageId;
  readonly tenantId: TenantId;
  readonly conversationId: ConversationId;
  readonly customerId: CustomerId;
  // Channel of the inbound message. Drives which orchestrator handles
  // the draft. v0 covers email, sms, and voice (transcribed voicemail).
  readonly channel: 'email' | 'sms' | 'voice';
  readonly subject: string | null;
  readonly body: string | null;
  readonly externalId: string | null;
  readonly externalVendor: string | null;
  // Email channel: customer's first-known email. Null on SMS rows.
  readonly customerEmail: string | null;
  // SMS channel: customer's first-known phone in E.164. Null on email rows.
  readonly customerPhone: string | null;
  readonly customerDisplayName: string | null;
  readonly tenantName: string;
}

interface NeedDraftRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly conversation_id: string;
  readonly customer_id: string;
  readonly channel: 'email' | 'sms' | 'voice';
  readonly subject: string | null;
  readonly body: string | null;
  readonly external_id: string | null;
  readonly external_vendor: string | null;
  readonly customer_email: string | null;
  readonly customer_phone: string | null;
  readonly customer_display_name: string | null;
  readonly tenant_name: string;
}

// Privileged cross-tenant query. Returns inbound email and SMS messages
// that have not yet been drafted (action_id IS NULL) — the queue for
// the agent orchestrator's draft cycle. Bypasses RLS for the same
// reason listShippableActions does: cross-tenant cycle handler.
//
// Joins customer + tenant lookups so the orchestrator has everything it
// needs to address the reply and personalize the prompt without a
// follow-up round trip. Both first-known email and first-known phone
// are pulled (one will be null per channel; the consumer dispatches).
export async function listInboundMessagesNeedingDraft(
  limit = 100,
): Promise<readonly InboundMessageNeedingDraft[]> {
  const result = await getAuthPool().query<NeedDraftRow>(
    `SELECT m.id, m.tenant_id, m.conversation_id, m.customer_id, m.channel,
            m.subject, m.body,
            m.external_id, m.external_vendor,
            c.display_name AS customer_display_name,
            t.name AS tenant_name,
            (SELECT phone_e164 FROM customer_phones cp
              WHERE cp.customer_id = m.customer_id
              ORDER BY cp.created_at ASC LIMIT 1) AS customer_phone,
            (SELECT email::text FROM customer_emails ce
              WHERE ce.customer_id = m.customer_id
              ORDER BY ce.created_at ASC LIMIT 1) AS customer_email
       FROM messages m
       JOIN customers c ON c.id = m.customer_id
       JOIN tenants t ON t.id = m.tenant_id
      WHERE m.direction = 'inbound'
        AND m.channel IN ('email', 'sms', 'voice')
        AND m.action_id IS NULL
      ORDER BY m.created_at ASC
      LIMIT $1`,
    [limit],
  );
  return result.rows.map((row) => ({
    id: messageId(row.id),
    tenantId: row.tenant_id as TenantId,
    conversationId: row.conversation_id as ConversationId,
    customerId: row.customer_id as CustomerId,
    channel: row.channel,
    subject: row.subject,
    body: row.body,
    externalId: row.external_id,
    externalVendor: row.external_vendor,
    customerEmail: row.customer_email,
    customerPhone: row.customer_phone,
    customerDisplayName: row.customer_display_name,
    tenantName: row.tenant_name,
  }));
}
