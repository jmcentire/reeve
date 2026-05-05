// Unit tests for the notification-type registry + default-prefs map.
// Pure: no DB, no I/O.

import { describe, expect, it } from 'vitest';
import {
  ALL_CHANNELS,
  NOTIFICATION_TYPES,
  defaultPreferenceFor,
  isNotificationChannel,
  isNotificationType,
} from '../../src/notifications/types.ts';

describe('NOTIFICATION_TYPES', () => {
  it('exposes a non-empty registry with unique types', () => {
    expect(NOTIFICATION_TYPES.length).toBeGreaterThan(0);
    const seen = new Set<string>();
    for (const meta of NOTIFICATION_TYPES) {
      expect(seen.has(meta.type)).toBe(false);
      seen.add(meta.type);
      expect(meta.label.trim()).not.toBe('');
      expect(meta.description.trim()).not.toBe('');
    }
  });
});

describe('defaultPreferenceFor', () => {
  it('action_needs_review defaults to in_app + email on, sms + push off', () => {
    expect(defaultPreferenceFor('action_needs_review', 'in_app')).toBe(true);
    expect(defaultPreferenceFor('action_needs_review', 'email')).toBe(true);
    expect(defaultPreferenceFor('action_needs_review', 'sms')).toBe(false);
    expect(defaultPreferenceFor('action_needs_review', 'push')).toBe(false);
  });

  it('every type defines all four channels (no holes)', () => {
    for (const meta of NOTIFICATION_TYPES) {
      for (const ch of ALL_CHANNELS) {
        const v = defaultPreferenceFor(meta.type, ch);
        expect(typeof v).toBe('boolean');
      }
    }
  });

  it('in_app default is on for every registered type', () => {
    for (const meta of NOTIFICATION_TYPES) {
      expect(defaultPreferenceFor(meta.type, 'in_app')).toBe(true);
    }
  });
});

describe('type-guard predicates', () => {
  it('isNotificationType matches every registered type and rejects junk', () => {
    for (const meta of NOTIFICATION_TYPES) expect(isNotificationType(meta.type)).toBe(true);
    expect(isNotificationType('not_a_real_type')).toBe(false);
    expect(isNotificationType('')).toBe(false);
  });

  it('isNotificationChannel accepts the four channels and rejects junk', () => {
    for (const ch of ALL_CHANNELS) expect(isNotificationChannel(ch)).toBe(true);
    expect(isNotificationChannel('slack')).toBe(false);
    expect(isNotificationChannel('')).toBe(false);
  });
});
