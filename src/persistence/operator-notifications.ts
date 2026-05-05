// Operator-notification inbox persistence. Append-style: every
// publish writes one row. The only mutation we permit is toggling
// read_at; a column-level grant in the migration enforces this.
//
// All reads/writes are tenant-scoped via withTenant; the inbox is
// not cross-tenant queryable. The bell-icon route reads via the
// current operator's session; mark-read updates by id under the
// operator's tenant context (RLS enforces isolation).

import type { OperatorId, TenantId } from '../domain/types.js';
import type { NotificationChannel, NotificationType } from '../notifications/types.js';
import { withTenant } from './tenant-context.js';

export interface OperatorNotification {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly operatorId: OperatorId;
  readonly notificationType: NotificationType;
  readonly title: string;
  readonly body: string;
  readonly linkUrl: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly deliveredChannels: readonly NotificationChannel[];
  readonly readAt: Date | null;
  readonly createdAt: Date;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly operator_id: string;
  readonly notification_type: string;
  readonly title: string;
  readonly body: string;
  readonly link_url: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly delivered_channels: readonly string[];
  readonly read_at: Date | null;
  readonly created_at: Date;
}

function rowTo(row: Row): OperatorNotification {
  return {
    id: row.id,
    tenantId: row.tenant_id as TenantId,
    operatorId: row.operator_id as OperatorId,
    notificationType: row.notification_type as NotificationType,
    title: row.title,
    body: row.body,
    linkUrl: row.link_url,
    metadata: row.metadata,
    deliveredChannels: row.delivered_channels as readonly NotificationChannel[],
    readAt: row.read_at,
    createdAt: row.created_at,
  };
}

export interface InsertNotificationArgs {
  readonly operatorId: OperatorId;
  readonly notificationType: NotificationType;
  readonly title: string;
  readonly body: string;
  readonly linkUrl?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly deliveredChannels?: readonly NotificationChannel[];
}

export async function insertOperatorNotification(
  tenantId: TenantId,
  args: InsertNotificationArgs,
): Promise<OperatorNotification> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO operator_notifications (
         tenant_id, operator_id, notification_type, title, body,
         link_url, metadata, delivered_channels
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, tenant_id, operator_id, notification_type, title, body,
                 link_url, metadata, delivered_channels, read_at, created_at`,
      [
        tenantId,
        args.operatorId,
        args.notificationType,
        args.title,
        args.body,
        args.linkUrl ?? null,
        args.metadata ?? {},
        args.deliveredChannels ?? [],
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('insert operator_notification returned no row');
    return rowTo(row);
  });
}

export interface ListInboxOptions {
  readonly operatorId: OperatorId;
  readonly limit?: number;
  readonly unreadOnly?: boolean;
}

export async function listInboxFor(
  tenantId: TenantId,
  options: ListInboxOptions,
): Promise<readonly OperatorNotification[]> {
  const limit = options.limit ?? 50;
  return withTenant(tenantId, async (client) => {
    if (options.unreadOnly) {
      const result = await client.query<Row>(
        `SELECT id, tenant_id, operator_id, notification_type, title, body,
                link_url, metadata, delivered_channels, read_at, created_at
           FROM operator_notifications
          WHERE operator_id = $1
            AND read_at IS NULL
          ORDER BY created_at DESC
          LIMIT $2`,
        [options.operatorId, limit],
      );
      return result.rows.map(rowTo);
    }
    const result = await client.query<Row>(
      `SELECT id, tenant_id, operator_id, notification_type, title, body,
              link_url, metadata, delivered_channels, read_at, created_at
         FROM operator_notifications
        WHERE operator_id = $1
        ORDER BY created_at DESC
        LIMIT $2`,
      [options.operatorId, limit],
    );
    return result.rows.map(rowTo);
  });
}

export async function countUnreadFor(tenantId: TenantId, operatorId: OperatorId): Promise<number> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ c: string }>(
      `SELECT count(*)::text AS c
         FROM operator_notifications
        WHERE operator_id = $1 AND read_at IS NULL`,
      [operatorId],
    );
    return Number(result.rows[0]?.c ?? '0');
  });
}

// Mark-read is idempotent: setting read_at on an already-read row
// is allowed (refreshing the timestamp would be misleading, so we
// preserve the original via COALESCE).
export async function markNotificationRead(
  tenantId: TenantId,
  operatorId: OperatorId,
  notificationId: string,
): Promise<OperatorNotification | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `UPDATE operator_notifications
          SET read_at = COALESCE(read_at, now())
        WHERE id = $1 AND operator_id = $2
        RETURNING id, tenant_id, operator_id, notification_type, title, body,
                  link_url, metadata, delivered_channels, read_at, created_at`,
      [notificationId, operatorId],
    );
    const row = result.rows[0];
    return row ? rowTo(row) : null;
  });
}

export async function markAllNotificationsRead(
  tenantId: TenantId,
  operatorId: OperatorId,
): Promise<number> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query(
      `UPDATE operator_notifications
          SET read_at = now()
        WHERE operator_id = $1 AND read_at IS NULL`,
      [operatorId],
    );
    return result.rowCount ?? 0;
  });
}
