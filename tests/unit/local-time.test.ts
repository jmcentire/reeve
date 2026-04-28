// Unit tests for the timezone helper. Pinned dates exercise the major
// edge cases: stable UTC offsets, DST transitions in both spring-forward
// and fall-back, and the 24-hour boundary.

import { describe, expect, it } from 'vitest';
import { localClockIn } from '../../src/observability/local-time.js';

describe('localClockIn', () => {
  it('returns local hour and minute in a stable timezone', () => {
    // 2026-01-15T12:00:00Z is 06:00 in America/Chicago (UTC-6).
    const clock = localClockIn(new Date('2026-01-15T12:00:00Z'), 'America/Chicago');
    expect(clock.hour).toBe(6);
    expect(clock.minute).toBe(0);
    expect(clock.localDate).toBe('2026-01-15');
  });

  it('returns local hour in a timezone east of UTC', () => {
    // 2026-01-15T12:00:00Z is 13:00 in Europe/London (UTC+0 in winter,
    // but the test time is 12:00Z so Europe/London local is 12:00).
    const clock = localClockIn(new Date('2026-01-15T12:00:00Z'), 'Europe/London');
    expect(clock.hour).toBe(12);
  });

  it('handles spring-forward DST: America/Chicago jumps from 02:00 to 03:00 on second Sunday in March', () => {
    // 2026-03-08 02:30 doesn't exist in Chicago; UTC equivalent is 08:30.
    // Anything between 07:00Z and 08:00Z is the lost hour.
    // 09:00Z lands at 04:00 local (post-jump).
    const clock = localClockIn(new Date('2026-03-08T09:00:00Z'), 'America/Chicago');
    expect(clock.hour).toBe(4);
    expect(clock.localDate).toBe('2026-03-08');
  });

  it('handles fall-back DST: America/Chicago repeats 01:00–02:00 on first Sunday in November', () => {
    // 2026-11-01: at 06:00Z, Chicago has just had its second 01:00.
    // 06:30Z lands at 01:30 local.
    const clock = localClockIn(new Date('2026-11-01T06:30:00Z'), 'America/Chicago');
    expect(clock.hour).toBe(1);
    expect(clock.minute).toBe(30);
    expect(clock.localDate).toBe('2026-11-01');
  });

  it('returns the local date for a given timezone, not the UTC date', () => {
    // 2026-04-30T03:00:00Z is 22:00 on 2026-04-29 in Chicago.
    const clock = localClockIn(new Date('2026-04-30T03:00:00Z'), 'America/Chicago');
    expect(clock.localDate).toBe('2026-04-29');
    expect(clock.hour).toBe(22);
  });

  it('handles Asia/Tokyo (UTC+9, no DST)', () => {
    // 2026-04-30T00:00:00Z is 09:00 same day in Tokyo.
    const clock = localClockIn(new Date('2026-04-30T00:00:00Z'), 'Asia/Tokyo');
    expect(clock.hour).toBe(9);
    expect(clock.localDate).toBe('2026-04-30');
  });
});
