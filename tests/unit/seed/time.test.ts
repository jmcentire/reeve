// Seed-side relative-time helpers. Offsets are computed from an INJECTED
// `now`, never a literal, and the SQL fragment mirrors analyst-projections.ts
// so backdated rows land in the projections' windows.

import { describe, expect, it } from 'vitest';
import { daysAgoDate, minutesAgoDate, relativeInterval } from '../../../src/seed/time.js';

describe('daysAgoDate / minutesAgoDate', () => {
  // Injected clock — deterministic input, not a wall-clock read.
  const now = new Date(1_700_000_000_000);

  it('daysAgoDate subtracts exactly n days from the injected now', () => {
    expect(daysAgoDate(0, now).getTime()).toBe(now.getTime());
    expect(daysAgoDate(1, now).getTime()).toBe(now.getTime() - 86_400_000);
    expect(daysAgoDate(30, now).getTime()).toBe(now.getTime() - 30 * 86_400_000);
  });

  it('minutesAgoDate subtracts exactly n minutes from the injected now', () => {
    expect(minutesAgoDate(0, now).getTime()).toBe(now.getTime());
    expect(minutesAgoDate(90, now).getTime()).toBe(now.getTime() - 90 * 60_000);
  });

  it('is relative to whatever now is injected', () => {
    const other = new Date(1_600_000_000_000);
    expect(daysAgoDate(7, other).getTime()).toBe(other.getTime() - 7 * 86_400_000);
    expect(daysAgoDate(7, now).getTime()).not.toBe(daysAgoDate(7, other).getTime());
  });
});

describe('relativeInterval', () => {
  it('mirrors the analyst-projections wall-clock-relative SQL fragment', () => {
    expect(relativeInterval(1)).toBe("now() - ($1::int || ' days')::interval");
    expect(relativeInterval(3)).toBe("now() - ($3::int || ' days')::interval");
  });
});
