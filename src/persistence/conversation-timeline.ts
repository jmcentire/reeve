// Customer-keyed conversation timeline projection. Returns a chronological
// merge of messages and calendar events linked to a customer — the data
// shape the operator-facing chat UI reads to show "what's been happening
// with this customer." The whole point of cross-channel dedup is that
// the same human's email and calendar appearance both surface here.
//
// Two queries (one per source) merged in TS rather than a SQL UNION
// because the row shapes differ enough that the UNION would require
// coercing every column to TEXT or NULL — clearer to keep the types
// honest and pay the extra round trip.

import type { CustomerId, TenantId } from '../domain/types.js';
import type { ConversationId } from './conversations.js';
import { withTenant } from './tenant-context.js';

export type TimelineItem =
  | {
      readonly type: 'message';
      readonly id: string;
      readonly occurredAt: Date;
      readonly conversationId: ConversationId;
      readonly direction: 'inbound' | 'outbound';
      readonly channel: 'sms' | 'voice' | 'email' | 'web' | 'system';
      readonly subject: string | null;
      readonly preview: string | null;
    }
  | {
      readonly type: 'calendar_event';
      readonly id: string;
      readonly occurredAt: Date;
      readonly externalVendor: string;
      readonly externalId: string;
      readonly summary: string | null;
      readonly startsAt: Date;
      readonly endsAt: Date;
      readonly status: 'confirmed' | 'tentative' | 'cancelled';
    };

export interface TimelineOptions {
  readonly limit?: number; // default 100
  readonly direction?: 'asc' | 'desc'; // default 'desc' (newest first)
}

const DEFAULT_LIMIT = 100;
const PREVIEW_CHARS = 200;

interface MessageRow {
  readonly id: string;
  readonly conversation_id: string;
  readonly direction: 'inbound' | 'outbound';
  readonly channel: 'sms' | 'voice' | 'email' | 'web' | 'system';
  readonly subject: string | null;
  readonly body: string | null;
  readonly received_at: Date | null;
  readonly created_at: Date;
}

interface EventRow {
  readonly id: string;
  readonly external_vendor: string;
  readonly external_id: string;
  readonly summary: string | null;
  readonly starts_at: Date;
  readonly ends_at: Date;
  readonly status: 'confirmed' | 'tentative' | 'cancelled';
}

export async function getConversationTimeline(
  tenantId: TenantId,
  customerId: CustomerId,
  options: TimelineOptions = {},
): Promise<TimelineItem[]> {
  const limit = options.limit ?? DEFAULT_LIMIT;
  const direction = options.direction ?? 'desc';

  return withTenant(tenantId, async (client) => {
    const [messages, events] = await Promise.all([
      client.query<MessageRow>(
        `SELECT id, conversation_id, direction, channel, subject, body, received_at, created_at
           FROM messages
          WHERE customer_id = $1
          ORDER BY COALESCE(received_at, created_at) DESC
          LIMIT $2`,
        [customerId, limit],
      ),
      client.query<EventRow>(
        `SELECT e.id, e.external_vendor, e.external_id,
                e.summary, e.starts_at, e.ends_at, e.status
           FROM external_calendar_events e
           JOIN external_calendar_event_customers ec ON ec.event_id = e.id
          WHERE ec.customer_id = $1
          ORDER BY e.starts_at DESC
          LIMIT $2`,
        [customerId, limit],
      ),
    ]);

    const items: TimelineItem[] = [
      ...messages.rows.map((r) => messageRowToItem(r)),
      ...events.rows.map((r) => eventRowToItem(r)),
    ];

    items.sort((a, b) => {
      const cmp = a.occurredAt.getTime() - b.occurredAt.getTime();
      return direction === 'desc' ? -cmp : cmp;
    });

    return items.slice(0, limit);
  });
}

function messageRowToItem(row: MessageRow): TimelineItem {
  const occurredAt = row.received_at ?? row.created_at;
  const preview = row.body ? row.body.slice(0, PREVIEW_CHARS) : null;
  return {
    type: 'message',
    id: row.id,
    occurredAt,
    conversationId: row.conversation_id as ConversationId,
    direction: row.direction,
    channel: row.channel,
    subject: row.subject,
    preview,
  };
}

function eventRowToItem(row: EventRow): TimelineItem {
  return {
    type: 'calendar_event',
    id: row.id,
    occurredAt: row.starts_at,
    externalVendor: row.external_vendor,
    externalId: row.external_id,
    summary: row.summary,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    status: row.status,
  };
}
