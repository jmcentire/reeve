// Integration tests for the operator-notifications inbox + the
// preferences matrix. Real Postgres; tenant context applied via
// withTenant; mark-read uses the column-level UPDATE grant.

import { afterAll, describe, expect, it } from 'vitest';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import {
  effectivePreferenceFor,
  listPreferencesFor,
  setPreference,
} from '../../../src/persistence/operator-notification-prefs.js';
import {
  countUnreadFor,
  insertOperatorNotification,
  listInboxFor,
  markAllNotificationsRead,
  markNotificationRead,
} from '../../../src/persistence/operator-notifications.js';
import { createOperator } from '../../../src/persistence/operators.js';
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

describe('insertOperatorNotification + listInboxFor', () => {
  it('stores a notification and reads it back', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-notif@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const inserted = await insertOperatorNotification(tenant.id, {
      operatorId: owner.id,
      notificationType: 'action_needs_review',
      title: 'New email reply needs your review',
      body: 'The receptionist drafted a reply',
      linkUrl: 'https://example.invalid/review#action-abc',
      metadata: { action_id: 'abc-123' },
      deliveredChannels: ['email'],
    });
    expect(inserted.notificationType).toBe('action_needs_review');
    expect(inserted.readAt).toBeNull();
    expect(inserted.deliveredChannels).toEqual(['email']);
    expect(inserted.metadata).toEqual({ action_id: 'abc-123' });

    const inbox = await listInboxFor(tenant.id, { operatorId: owner.id });
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.id).toBe(inserted.id);
  });

  it('returns rows newest-first and respects unreadOnly', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-list-notif@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const a = await insertOperatorNotification(tenant.id, {
      operatorId: owner.id,
      notificationType: 'action_needs_review',
      title: 'A',
      body: 'a',
    });
    await new Promise((r) => setTimeout(r, 5));
    const b = await insertOperatorNotification(tenant.id, {
      operatorId: owner.id,
      notificationType: 'action_needs_review',
      title: 'B',
      body: 'b',
    });
    await markNotificationRead(tenant.id, owner.id, a.id);
    const inbox = await listInboxFor(tenant.id, { operatorId: owner.id });
    expect(inbox.map((r) => r.id)).toEqual([b.id, a.id]);

    const unread = await listInboxFor(tenant.id, {
      operatorId: owner.id,
      unreadOnly: true,
    });
    expect(unread.map((r) => r.id)).toEqual([b.id]);
  });
});

describe('markNotificationRead / markAllNotificationsRead', () => {
  it('mark-read flips read_at and is idempotent', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-mark@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const n = await insertOperatorNotification(tenant.id, {
      operatorId: owner.id,
      notificationType: 'team_member_joined',
      title: 'A new teammate joined',
      body: 'jay accepted the invite',
    });
    expect(await countUnreadFor(tenant.id, owner.id)).toBe(1);
    const read1 = await markNotificationRead(tenant.id, owner.id, n.id);
    expect(read1?.readAt).not.toBeNull();
    const firstReadAt = read1?.readAt?.getTime();
    // Idempotent: COALESCE preserves the first read_at.
    const read2 = await markNotificationRead(tenant.id, owner.id, n.id);
    expect(read2?.readAt?.getTime()).toBe(firstReadAt);
    expect(await countUnreadFor(tenant.id, owner.id)).toBe(0);
  });

  it('mark-all-read flips every unread row for the operator', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-markall@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    for (let i = 0; i < 3; i += 1) {
      await insertOperatorNotification(tenant.id, {
        operatorId: owner.id,
        notificationType: 'action_needs_review',
        title: `n${i}`,
        body: 'b',
      });
    }
    expect(await countUnreadFor(tenant.id, owner.id)).toBe(3);
    const flipped = await markAllNotificationsRead(tenant.id, owner.id);
    expect(flipped).toBe(3);
    expect(await countUnreadFor(tenant.id, owner.id)).toBe(0);
  });

  it('mark-read returns null for an id that does not belong to the operator', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-foreign@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    const journey = await createOperator(tenant.id, {
      email: 'jay-foreign@example.com',
      displayName: 'Jay',
      status: 'active',
      role: 'journeyman',
    });
    const n = await insertOperatorNotification(tenant.id, {
      operatorId: journey.id,
      notificationType: 'action_needs_review',
      title: "jay's row",
      body: 'b',
    });
    const result = await markNotificationRead(tenant.id, owner.id, n.id);
    expect(result).toBeNull();
  });
});

describe('preferences: defaults + setPreference + listPreferencesFor', () => {
  it('effectivePreferenceFor falls through to the default when no row exists', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-prefs-default@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    expect(await effectivePreferenceFor(tenant.id, owner.id, 'action_needs_review', 'email')).toBe(
      true,
    );
    expect(await effectivePreferenceFor(tenant.id, owner.id, 'action_needs_review', 'sms')).toBe(
      false,
    );
    expect(await listPreferencesFor(tenant.id, owner.id)).toHaveLength(0);
  });

  it('setPreference inserts an override that beats the default', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-prefs-set@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    // Default for action_needs_review:email is true; set false.
    await setPreference(tenant.id, owner.id, 'action_needs_review', 'email', false);
    expect(await effectivePreferenceFor(tenant.id, owner.id, 'action_needs_review', 'email')).toBe(
      false,
    );
    const prefs = await listPreferencesFor(tenant.id, owner.id);
    expect(prefs).toHaveLength(1);
    expect(prefs[0]?.notificationType).toBe('action_needs_review');
    expect(prefs[0]?.channel).toBe('email');
    expect(prefs[0]?.enabled).toBe(false);
  });

  it('setPreference upserts an existing override (idempotent same-value writes)', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-prefs-upsert@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    // Default for action_needs_review:email is true. Override to
    // false twice — second write upserts and keeps the row at false.
    await setPreference(tenant.id, owner.id, 'action_needs_review', 'email', false);
    await setPreference(tenant.id, owner.id, 'action_needs_review', 'email', false);
    const prefs = await listPreferencesFor(tenant.id, owner.id);
    expect(prefs).toHaveLength(1);
    expect(prefs[0]?.enabled).toBe(false);
  });

  it('setting back to the default deletes the override row (no redundant rows)', async () => {
    const tenant = await createTestTenant();
    const owner = await createOperator(tenant.id, {
      email: 'owner-prefs-revert@example.com',
      displayName: 'Owner',
      status: 'active',
    });
    // Override away from default, then back to default.
    await setPreference(tenant.id, owner.id, 'action_needs_review', 'email', false);
    expect(await listPreferencesFor(tenant.id, owner.id)).toHaveLength(1);
    await setPreference(tenant.id, owner.id, 'action_needs_review', 'email', true);
    expect(await listPreferencesFor(tenant.id, owner.id)).toHaveLength(0);
    expect(await effectivePreferenceFor(tenant.id, owner.id, 'action_needs_review', 'email')).toBe(
      true,
    );
  });
});
