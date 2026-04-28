// Morning-summary audit persistence. The cycle uses (tenant_id,
// local_date) as the idempotency key — if a row exists for today's
// local date in the operator's timezone, the cycle skips that tenant.
// PK enforces this even under concurrent runs.

import type { OperatorId, TenantId } from '../domain/types.js';
import type { ChatTurnId } from './operator-chat.js';
import { withTenant } from './tenant-context.js';

export interface MorningSummaryRecord {
  readonly tenantId: TenantId;
  readonly localDate: string; // YYYY-MM-DD
  readonly sentAt: Date;
  readonly bodyText: string;
  readonly sentToEmail: string | null;
  readonly chatTurnId: ChatTurnId | null;
  readonly metrics: Readonly<Record<string, unknown>>;
}

interface Row {
  readonly tenant_id: string;
  readonly local_date: string;
  readonly sent_at: Date;
  readonly body_text: string;
  readonly sent_to_email: string | null;
  readonly chat_turn_id: string | null;
  readonly metrics: Record<string, unknown>;
}

function rowToRecord(row: Row): MorningSummaryRecord {
  return {
    tenantId: row.tenant_id as TenantId,
    localDate: row.local_date,
    sentAt: row.sent_at,
    bodyText: row.body_text,
    sentToEmail: row.sent_to_email,
    chatTurnId: row.chat_turn_id ? (row.chat_turn_id as ChatTurnId) : null,
    metrics: row.metrics,
  };
}

export interface RecordSummaryArgs {
  readonly localDate: string;
  readonly bodyText: string;
  readonly sentToEmail: string | null;
  readonly chatTurnId: ChatTurnId | null;
  readonly metrics: Readonly<Record<string, unknown>>;
}

// Idempotent. Returns the existing row when (tenant, local_date) is
// already present so the cycle handler can detect "we already sent
// this today" without an extra read.
export async function recordMorningSummary(
  tenantId: TenantId,
  args: RecordSummaryArgs,
): Promise<{ record: MorningSummaryRecord; created: boolean }> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row & { xmax: string }>(
      `INSERT INTO tenant_morning_summaries
          (tenant_id, local_date, body_text, sent_to_email, chat_turn_id, metrics)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, local_date) DO UPDATE
         SET local_date = tenant_morning_summaries.local_date
       RETURNING tenant_id, local_date::text AS local_date, sent_at, body_text,
                 sent_to_email, chat_turn_id, metrics, xmax`,
      [tenantId, args.localDate, args.bodyText, args.sentToEmail, args.chatTurnId, args.metrics],
    );
    const row = result.rows[0];
    if (!row) throw new Error('recordMorningSummary returned no row');
    return { record: rowToRecord(row), created: row.xmax === '0' };
  });
}

export async function hasSummaryForLocalDate(
  tenantId: TenantId,
  localDate: string,
): Promise<boolean> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM tenant_morning_summaries
          WHERE local_date = $1
       ) AS exists`,
      [localDate],
    );
    return result.rows[0]?.exists === true;
  });
}

// Hint type for the chat-turn linkage; defined here so callers don't
// need to import operator-chat just for this.
export type { ChatTurnId } from './operator-chat.js';
export type { OperatorId };
