// Notification types + channels + default preferences.
//
// Types are registered (not free-form) so the publisher rejects
// unknown types at compile time and the preferences page can
// enumerate everything the operator can opt in or out of. New
// notification kinds add an entry here; nothing else needs to
// change to make them targetable.
//
// Channels: email + in_app are wired in slice #3. SMS + push are
// reserved in the type so the schema and preferences UI accept
// them without a follow-up migration when those deliverers land.

export type NotificationType =
  | 'action_needs_review'
  | 'team_member_joined'
  | 'invite_revoked'
  | 'role_changed'
  | 'ownership_transferred';

export type NotificationChannel = 'email' | 'in_app' | 'sms' | 'push';

// The fan-out payload. Lives here (not in publisher.ts) so render.ts can
// type its argument without importing from publisher.ts — that back-edge
// (render → publisher, type-only) closed an intra-module cycle that the
// GAP-F-010 cycle gate flagged. publisher.ts re-exports this for existing
// importers.
export interface NotificationPayload {
  readonly type: NotificationType;
  readonly title: string;
  readonly body: string;
  readonly linkUrl?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface NotificationTypeMetadata {
  readonly type: NotificationType;
  // Short label for the preferences UI.
  readonly label: string;
  // One-sentence description of when this notification fires.
  readonly description: string;
  // Whether the operator can opt out at all. Some notifications are
  // mandatory (e.g., compliance); v0.5 has none.
  readonly optional: boolean;
}

export const NOTIFICATION_TYPES: readonly NotificationTypeMetadata[] = [
  {
    type: 'action_needs_review',
    label: 'Action needs review',
    description:
      "An agent drafted an action that's waiting on your decision. Fires for actions in categories you can decide on.",
    optional: true,
  },
  {
    type: 'team_member_joined',
    label: 'Team member joined',
    description: 'A teammate accepted an invite and is now active in your tenant.',
    optional: true,
  },
  {
    type: 'invite_revoked',
    label: 'Invite revoked',
    description: 'A pending invite was revoked.',
    optional: true,
  },
  {
    type: 'role_changed',
    label: 'Role changed',
    description: 'Your role on the team changed.',
    optional: true,
  },
  {
    type: 'ownership_transferred',
    label: 'Ownership transferred',
    description: 'Tenant ownership transferred to or from you.',
    optional: true,
  },
];

export const ALL_CHANNELS: readonly NotificationChannel[] = ['email', 'in_app', 'sms', 'push'];

// Default preferences. Sparse: only entries that differ from the
// "in_app only, everything else off" baseline land here. The
// effective-prefs lookup falls through to this map when no DB row
// exists for a (type, channel) pair.
//
// Reasoning:
// - in_app: always on by default. The bell icon is the operator's
//   primary surface; turning it off would mean missing things.
// - email: on for action_needs_review (the most actionable surface)
//   and ownership_transferred (legal-record-of-the-merchant
//   moments). Off for the others — they're operationally important
//   but in_app is enough for v0.5.
// - sms / push: off by default everywhere. Operators who want
//   high-urgency push or SMS opt in explicitly.
const DEFAULTS: Readonly<Record<NotificationType, Readonly<Record<NotificationChannel, boolean>>>> =
  {
    action_needs_review: { in_app: true, email: true, sms: false, push: false },
    team_member_joined: { in_app: true, email: false, sms: false, push: false },
    invite_revoked: { in_app: true, email: false, sms: false, push: false },
    role_changed: { in_app: true, email: false, sms: false, push: false },
    ownership_transferred: {
      in_app: true,
      email: true,
      sms: false,
      push: false,
    },
  };

export function defaultPreferenceFor(
  type: NotificationType,
  channel: NotificationChannel,
): boolean {
  return DEFAULTS[type][channel];
}

export function isNotificationType(s: string): s is NotificationType {
  return NOTIFICATION_TYPES.some((t) => t.type === s);
}

export function isNotificationChannel(s: string): s is NotificationChannel {
  return ALL_CHANNELS.includes(s as NotificationChannel);
}
