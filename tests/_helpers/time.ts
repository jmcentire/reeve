// Shared time-assertion helpers (plan 04, Phase 0).
//
// Two problems these solve:
//   1. Relative "N ago" epoch math, computed from an INJECTED base so a test
//      that pins a clock (`now?: Date`, e.g. morning-summary.ts:32) can compute
//      seed offsets against that same clock instead of racing the wall clock.
//   2. Window assertions on a RUNTIME-produced timestamp — generalizes the
//      fail-closed.test.ts pattern
//        expect(x.getTime()).toBeGreaterThan(before + 45_000)
//        expect(x.getTime()).toBeLessThan(before + 90_000)
//      into one call. Asserting `x.getTime() === <literal>` is the anti-pattern
//      the timestamp lint (ops/scripts/check-no-literal-timestamps.ts) forbids;
//      these helpers are the sanctioned alternative.

import { expect } from 'vitest';

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;

// Epoch-ms `n` minutes before `base` (default: wall clock). Pass a fixed
// `base` (e.g. an injected `now.getTime()`) to stay deterministic.
export function minutesAgo(n: number, base: number = Date.now()): number {
  return base - n * MS_PER_MINUTE;
}

// Epoch-ms `n` days before `base` (default: wall clock).
export function daysAgo(n: number, base: number = Date.now()): number {
  return base - n * MS_PER_DAY;
}

function toMs(value: Date | number): number {
  return value instanceof Date ? value.getTime() : value;
}

// Assert `actual` lands strictly inside (expected - tol, expected + tol).
// Mirrors the fail-closed.test.ts lease-window assertion: never `=== literal`,
// always a tolerance window around an expected center.
export function expectWithinWindow(
  actual: Date | number,
  expected: Date | number,
  toleranceMs: number,
): void {
  const a = toMs(actual);
  const e = toMs(expected);
  expect(a).toBeGreaterThan(e - toleranceMs);
  expect(a).toBeLessThan(e + toleranceMs);
}

// Sugar for "this value was stamped near `base`" (default: now). Allows up to
// 1s of forward clock skew so a server-`now()` row that lands a beat ahead of
// the client's `base` still passes.
export function expectRecent(
  actual: Date | number,
  withinMs: number,
  base: number = Date.now(),
): void {
  const a = toMs(actual);
  expect(a).toBeGreaterThan(base - withinMs);
  expect(a).toBeLessThanOrEqual(base + 1_000);
}
