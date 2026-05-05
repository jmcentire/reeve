// Per-operator notification preferences. Sparse storage: a row
// exists only when the operator has overridden the default for
// (notification_type, channel). Lookups fall through to the
// default map in src/notifications/types.ts.
//
// This shape keeps the prefs page usable: operators see the full
// matrix (rows = types, cols = channels) with the effective state,
// and toggling either inserts a row, updates one, or deletes back
// to default depending on the action.

import type { OperatorId, TenantId } from '../domain/types.js';
import {
  type NotificationChannel,
  type NotificationType,
  defaultPreferenceFor,
  isNotificationChannel,
  isNotificationType,
} from '../notifications/types.js';
import { withTenant } from './tenant-context.js';

export interface OperatorNotificationPref {
  readonly id: string;
  readonly operatorId: OperatorId;
  readonly notificationType: NotificationType;
  readonly channel: NotificationChannel;
  readonly enabled: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface Row {
  readonly id: string;
  readonly operator_id: string;
  readonly notification_type: string;
  readonly channel: string;
  readonly enabled: boolean;
  readonly created_at: Date;
  readonly updated_at: Date;
}

function rowTo(row: Row): OperatorNotificationPref | null {
  if (!isNotificationType(row.notification_type)) return null;
  if (!isNotificationChannel(row.channel)) return null;
  return {
    id: row.id,
    operatorId: row.operator_id as OperatorId,
    notificationType: row.notification_type,
    channel: row.channel,
    enabled: row.enabled,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Read-the-preference: for use in the publisher's fanout. Returns
// the operator's explicit preference if a row exists, otherwise the
// type-level default.
export async function effectivePreferenceFor(
  tenantId: TenantId,
  operatorId: OperatorId,
  type: NotificationType,
  channel: NotificationChannel,
): Promise<boolean> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ enabled: boolean }>(
      `SELECT enabled
         FROM operator_notification_prefs
        WHERE operator_id = $1
          AND notification_type = $2
          AND channel = $3`,
      [operatorId, type, channel],
    );
    const row = result.rows[0];
    if (row) return row.enabled;
    return defaultPreferenceFor(type, channel);
  });
}

// All explicit preferences for an operator. The settings page
// merges these with the defaults to render the full matrix.
export async function listPreferencesFor(
  tenantId: TenantId,
  operatorId: OperatorId,
): Promise<readonly OperatorNotificationPref[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT id, operator_id, notification_type, channel, enabled, created_at, updated_at
         FROM operator_notification_prefs
        WHERE operator_id = $1`,
      [operatorId],
    );
    const out: OperatorNotificationPref[] = [];
    for (const row of result.rows) {
      const pref = rowTo(row);
      if (pref) out.push(pref);
    }
    return out;
  });
}

// Upsert a preference. Reverting to the default (matching
// defaultPreferenceFor) deletes the row instead of storing a
// redundant override — keeps the table small and the lookup fast.
export async function setPreference(
  tenantId: TenantId,
  operatorId: OperatorId,
  type: NotificationType,
  channel: NotificationChannel,
  enabled: boolean,
): Promise<void> {
  if (enabled === defaultPreferenceFor(type, channel)) {
    await withTenant(tenantId, async (client) => {
      await client.query(
        `DELETE FROM operator_notification_prefs
          WHERE operator_id = $1
            AND notification_type = $2
            AND channel = $3`,
        [operatorId, type, channel],
      );
    });
    return;
  }
  await withTenant(tenantId, async (client) => {
    await client.query(
      `INSERT INTO operator_notification_prefs
         (tenant_id, operator_id, notification_type, channel, enabled)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (operator_id, notification_type, channel)
       DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
      [tenantId, operatorId, type, channel, enabled],
    );
  });
}
