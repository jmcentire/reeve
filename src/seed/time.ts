// Seed-side relative-time helpers (plan 04, Phase 1).
//
// The house style is wall-clock-RELATIVE, not literal: analyst-projections.ts
// windows on `now() - ($1 || ' days')::interval`, so a corpus only shows up in
// those windows if its rows are stamped relative to `now()`. These helpers
// compute offsets from an INJECTED `now` (never a `new Date('literal')` — that
// is exactly what the timestamp lint forbids in src/seed/**) so the corpus is
// temporally varied AND reproducible.

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;

// A Date `n` days before the injected `now`. Numeric-expression argument to
// `new Date` (never a string literal) — passes the timestamp lint.
export function daysAgoDate(n: number, now: Date): Date {
  return new Date(now.getTime() - n * MS_PER_DAY);
}

// A Date `n` minutes before the injected `now`.
export function minutesAgoDate(n: number, now: Date): Date {
  return new Date(now.getTime() - n * MS_PER_MINUTE);
}

// The parameterized SQL fragment for backdating a server-`now()` column to
// `$<index>` days ago. Mirrors analyst-projections.ts exactly, so a backdated
// row lands in the same window the projections read. Returns only the fragment
// (e.g. `now() - ($1::int || ' days')::interval`); the caller supplies the bind
// value. `daysAgoParamIndex` is the 1-based positional-parameter index.
export function relativeInterval(daysAgoParamIndex: number): string {
  return `now() - ($${daysAgoParamIndex}::int || ' days')::interval`;
}
