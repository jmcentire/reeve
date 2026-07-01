// Timestamp lint. runChecks is pure (no I/O): give it synthetic sources + a
// whitelist, get back findings. Coverage targets, modeled on
// tests/unit/check-prod-env.test.ts:
//   - the two named anti-patterns fire (in their respective scopes)
//   - the relative idiom passes
//   - runtime-vs-RUNTIME comparisons do NOT fire (only literal RHS does)
//   - the whitelist suppresses a flagged line
//   - `new Date('literal')` in tests/** is NOT flagged (scope is src/seed/**)

import { describe, expect, it } from 'vitest';
import {
  type SourceFile,
  type Whitelist,
  runChecks,
} from '../../ops/scripts/check-no-literal-timestamps.js';

const NO_WHITELIST: Whitelist = { allow: [] };

function file(path: string, source: string): SourceFile {
  return { path, source };
}

describe('runChecks — runtime-literal-assertion (a)', () => {
  it('flags x.getTime()).toBe(<numeric literal>) in a test file', () => {
    const findings = runChecks(
      [
        file(
          'tests/integration/foo.test.ts',
          'expect(p.occurredAt.getTime()).toBe(1729000000 * 1000);',
        ),
      ],
      NO_WHITELIST,
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe('runtime-literal-assertion');
  });

  it('flags .toEqual(new Date(<literal>)) in a test file', () => {
    const findings = runChecks(
      [
        file(
          'tests/unit/foo.test.ts',
          "expect(row.createdAt).toEqual(new Date('2026-04-20T00:00:00Z'));",
        ),
      ],
      NO_WHITELIST,
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe('runtime-literal-assertion');
  });

  it('does NOT flag getTime() compared to another RUNTIME getTime()', () => {
    const findings = runChecks(
      [
        file(
          'tests/unit/foo.test.ts',
          'expect(a.createdAt.getTime()).toBe(b.createdAt.getTime());',
        ),
      ],
      NO_WHITELIST,
    );
    expect(findings).toEqual([]);
  });

  it('does NOT flag getTime() compared to a captured variable', () => {
    const findings = runChecks(
      [file('tests/unit/foo.test.ts', 'expect(read2?.readAt?.getTime()).toBe(firstReadAt);')],
      NO_WHITELIST,
    );
    expect(findings).toEqual([]);
  });

  it('does NOT flag the sanctioned window helper', () => {
    const findings = runChecks(
      [
        file(
          'tests/integration/foo.test.ts',
          'expectWithinWindow(leaseUntil, beforeShip + 67_500, 22_500);',
        ),
      ],
      NO_WHITELIST,
    );
    expect(findings).toEqual([]);
  });

  it('ignores a match inside a // comment', () => {
    const findings = runChecks(
      [
        file(
          'tests/unit/foo.test.ts',
          '// expect(x.getTime()).toBe(1729000000 * 1000) is the anti-pattern',
        ),
      ],
      NO_WHITELIST,
    );
    expect(findings).toEqual([]);
  });
});

describe('runChecks — seed-literal-date (b)', () => {
  it("flags a planted new Date('literal') in src/seed/**", () => {
    const findings = runChecks(
      [file('src/seed/generators/long-tail-history.ts', "const born = new Date('2026-04-20');")],
      NO_WHITELIST,
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe('seed-literal-date');
  });

  it('does NOT flag the relative idiom (numeric-expression Date arg) in src/seed/**', () => {
    const findings = runChecks(
      [file('src/seed/time.ts', 'return new Date(now.getTime() - n * 86_400_000);')],
      NO_WHITELIST,
    );
    expect(findings).toEqual([]);
  });

  it("does NOT flag new Date('literal') in a test file (scope is src/seed/**)", () => {
    // Hundreds of tests use a literal date as an injected clock / vendor
    // fixture; rule (b) intentionally does not reach tests/**.
    const findings = runChecks(
      [
        file(
          'tests/integration/jobs/morning-summary.test.ts',
          "const now = new Date('2026-04-29T08:00:00Z');",
        ),
      ],
      NO_WHITELIST,
    );
    expect(findings).toEqual([]);
  });
});

describe('runChecks — whitelist', () => {
  const flagged = file(
    'tests/integration/imports/stripe-imports.test.ts',
    'expect(p.occurredAt.getTime()).toBe(1729000000 * 1000);',
  );

  it('flags the line with no whitelist', () => {
    expect(runChecks([flagged], NO_WHITELIST)).toHaveLength(1);
  });

  it('suppresses the line when the file is whitelisted (line is advisory)', () => {
    const whitelist: Whitelist = {
      allow: [
        {
          file: 'tests/integration/imports/stripe-imports.test.ts',
          reason: 'externally-supplied Stripe fixture timestamp',
        },
      ],
    };
    expect(runChecks([flagged], whitelist)).toEqual([]);
  });

  it('matches a whitelist entry against an absolute path via suffix', () => {
    const abs = file(
      '/Users/ci/reeve/tests/integration/imports/stripe-imports.test.ts',
      'expect(p.occurredAt.getTime()).toBe(1729000000 * 1000);',
    );
    const whitelist: Whitelist = {
      allow: [
        { file: 'tests/integration/imports/stripe-imports.test.ts', reason: 'vendor fixture' },
      ],
    };
    expect(runChecks([abs], whitelist)).toEqual([]);
  });
});

describe('runChecks — scope', () => {
  it('ignores files outside tests/** and src/seed/**', () => {
    const findings = runChecks(
      [file('src/persistence/foo.ts', "const born = new Date('2026-04-20');")],
      NO_WHITELIST,
    );
    expect(findings).toEqual([]);
  });
});
