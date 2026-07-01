// Timestamp lint (plan 04, Phase 0). Biome 1.9 has no custom-rule support, so
// this rule is a node script + unit test wired into `make verify`, modeled
// exactly on ops/scripts/check-prod-env.ts: a PURE `runChecks(files)` (no I/O)
// plus a thin `main()` that globs the tree.
//
// It forbids two NAMED anti-patterns, conservatively (flag these two shapes,
// not every `Date` usage — a regex lint that over-matches is worse than none):
//
//   (a) runtime-literal-assertion — a RUNTIME-produced timestamp asserted
//       against a fixed literal. `x.getTime()).toBe(<number>)` and
//       `.toEqual(new Date(<literal>))`. This is the stale-wall-clock bug:
//       the assertion passes today and rots the day the clock moves. Scope:
//       tests/** and src/seed/**. (Comparing two RUNTIME values —
//       `.toBe(other.getTime())`, `.toBe(someVar)` — is NOT flagged; only a
//       pure numeric/Date LITERAL on the right-hand side trips it.)
//
//   (b) seed-literal-date — a hardcoded `new Date('…literal…')` used as SEED
//       data. The seed harness's whole point is temporal variety RELATIVE to
//       an injected `now` (src/seed/time.ts: `now - offset`); a literal date
//       pins the corpus to a fixed instant and defeats it. Scope: src/seed/**
//       ONLY. It is intentionally NOT applied to tests/**: hundreds of tests
//       legitimately use `new Date('2026-…')` as an injected clock or a fixed
//       vendor fixture (deterministic INPUT, not a wall-clock race), and mass-
//       whitelisting them would make the lint noise, not signal. Extending (b)
//       to tests is the deferred open question #5 in the plan; the runtime-vs-
//       literal shape (a) is the one that actually rots in a test.
//
// The relative idiom (`new Date(now.getTime() - n * 86_400_000)`,
// `now() - ($1 || ' days')::interval`, `expectWithinWindow(...)`) passes both.
//
// A path+reason whitelist (ops/seed/timestamp-lint-whitelist.json) suppresses
// legitimate pre-existing hits (e.g. an externally-supplied vendor fixture
// timestamp whose field-fidelity is the point). `line` is advisory only.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface SourceFile {
  readonly path: string;
  readonly source: string;
}

export type FindingRule = 'runtime-literal-assertion' | 'seed-literal-date';

export interface Finding {
  readonly path: string;
  readonly line: number;
  readonly rule: FindingRule;
  readonly snippet: string;
  readonly message: string;
}

export interface WhitelistEntry {
  readonly file: string;
  readonly line?: number;
  readonly reason: string;
}

export interface Whitelist {
  readonly allow: readonly WhitelistEntry[];
}

// A RUNTIME timestamp (`x.getTime()`) closing an `expect(...)` and asserted
// against a PURE numeric literal (digits, `_` separators, and literal
// arithmetic like `1729000000 * 1000`). The literal-only RHS is what excludes
// `.toBe(other.getTime())` and `.toBe(someVar)`.
const GET_TIME_VS_NUMBER =
  /\.getTime\(\)\)\s*\.(?:toBe|toEqual|toStrictEqual)\(\s*-?\d[\d_]*(?:\s*[*/+-]\s*-?\d[\d_]*)*\s*\)/;

// A value asserted against a freshly-constructed literal Date —
// `.toEqual(new Date('2026-04-20'))` / `.toBe(new Date(1700000000000))`.
const ASSERT_VS_NEW_DATE_LITERAL =
  /\.(?:toBe|toEqual|toStrictEqual)\(\s*new Date\(\s*(?:['"][^'"]*['"]|-?\d)/;

// `new Date('…')` / `new Date("…")` with a non-empty string-literal argument.
// Numeric-expression args (`new Date(now.getTime() - x)`) and the no-arg form
// (`new Date()`) are the relative idiom and are NOT matched.
const NEW_DATE_STRING_LITERAL = /new Date\(\s*['"][^'")]+['"]\s*\)/;

function isTestPath(path: string): boolean {
  return /(^|\/)tests\//.test(path);
}

function isSeedPath(path: string): boolean {
  return /(^|\/)src\/seed\//.test(path);
}

// A match inside a `//` line comment is not live code — skip it so a commented
// example doesn't trip the lint.
function matchIsInLineComment(line: string, matchIndex: number): boolean {
  const comment = line.indexOf('//');
  return comment !== -1 && comment < matchIndex;
}

function isWhitelisted(finding: Finding, whitelist: Whitelist): boolean {
  return whitelist.allow.some(
    (entry) => finding.path === entry.file || finding.path.endsWith(entry.file),
  );
}

// PURE. No I/O — the caller supplies file contents and the whitelist. Returns
// only the findings NOT covered by the whitelist.
export function runChecks(
  files: readonly SourceFile[],
  whitelist: Whitelist = { allow: [] },
): Finding[] {
  const findings: Finding[] = [];

  for (const file of files) {
    const scanA = isTestPath(file.path) || isSeedPath(file.path);
    const scanB = isSeedPath(file.path);
    if (!scanA && !scanB) continue;

    const lines = file.source.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';

      if (scanA) {
        const m = GET_TIME_VS_NUMBER.exec(line) ?? ASSERT_VS_NEW_DATE_LITERAL.exec(line);
        if (m && !matchIsInLineComment(line, m.index)) {
          findings.push({
            path: file.path,
            line: i + 1,
            rule: 'runtime-literal-assertion',
            snippet: line.trim(),
            message:
              'runtime-produced timestamp asserted against a literal; use ' +
              'expectWithinWindow / expectRecent (tests/_helpers/time.ts) instead.',
          });
          continue;
        }
      }

      if (scanB) {
        const m = NEW_DATE_STRING_LITERAL.exec(line);
        if (m && !matchIsInLineComment(line, m.index)) {
          findings.push({
            path: file.path,
            line: i + 1,
            rule: 'seed-literal-date',
            snippet: line.trim(),
            message:
              "hardcoded `new Date('literal')` in src/seed defeats temporal " +
              'variety; derive from the injected `now` (src/seed/time.ts).',
          });
        }
      }
    }
  }

  return findings.filter((f) => !isWhitelisted(f, whitelist));
}

// ── thin main() — the only I/O boundary ─────────────────────────────────────

const IGNORE_DIRS = new Set(['node_modules', 'dist', '.git']);

function collectTsFiles(dir: string): string[] {
  let out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out; // directory absent (e.g. src/seed on an older checkout) — skip.
  }
  for (const name of entries) {
    if (IGNORE_DIRS.has(name)) continue;
    const full = `${dir}/${name}`;
    const st = statSync(full);
    if (st.isDirectory()) {
      out = out.concat(collectTsFiles(full));
    } else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function loadWhitelist(repoRoot: string): Whitelist {
  const path = `${repoRoot}/ops/seed/timestamp-lint-whitelist.json`;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as { allow?: unknown }).allow)
    ) {
      return parsed as Whitelist;
    }
  } catch {
    // No whitelist file → empty allow-list.
  }
  return { allow: [] };
}

function main(): void {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
  const scanRoots = [`${repoRoot}/tests`, `${repoRoot}/src/seed`];
  const files: SourceFile[] = [];
  for (const root of scanRoots) {
    for (const abs of collectTsFiles(root)) {
      files.push({ path: abs.slice(repoRoot.length + 1), source: readFileSync(abs, 'utf8') });
    }
  }

  const findings = runChecks(files, loadWhitelist(repoRoot));

  if (findings.length === 0) {
    console.error(`timestamp-lint: ${files.length} files scanned, 0 findings`);
    return;
  }

  for (const f of findings) {
    console.error(`[FAIL] ${f.path}:${f.line} (${f.rule}) — ${f.message}`);
    console.error(`         ${f.snippet}`);
  }
  console.error(`\ntimestamp-lint: ${findings.length} finding(s) across ${files.length} files`);
  process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
