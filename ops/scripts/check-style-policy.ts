// ops/scripts/check-style-policy.ts — the where-rules STYLE-POLICY gate
// (plan 05, Phase 0), wired into `make verify`. This is the STATIC half of the
// Zen-Garden restricted write-path: the design layer (src/web/design/**) is the
// single governed home for tokens / CSS / rules, and markup elsewhere may carry
// ONLY component classes + tokens — never utilities, raw hex, inline styles, or
// its own design tokens.
//
// Mirrors the check-*.ts shape: a PURE `runChecks(files)` core (unit-tested with
// synthetic files) + a thin `main()` that walks src/web from disk. It FAILS on:
//   (a) inline-style   — an inline `<style>` element outside src/web/design/**
//                        (email/pre-auth files are allow-listed exceptions);
//   (b) raw-hex        — a `#rrggbb` color outside src/web/design/** (same
//                        allow-list — HTML email requires literal colors);
//   (c) token-def      — a `:root` block or a `--color-*/--font-*` custom
//                        property defined outside src/web/design/**;
//   (d) utility-class  — a Tailwind utility class in any file NOT on the
//                        PRE-MIGRATION ALLOWLIST. The current ~24 utility pages
//                        are allow-listed (they migrate in Phase 1+); NEW design
//                        components + any migrated page MUST be utility-free.
//
// The allow-list SHRINKS as pages migrate off utilities — the end state is an
// empty allow-list and a Tailwind-free tree. Until then this gate bites only on
// NEW design/ code, so `make verify` stays green with the coexisting pages.

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type StyleViolationKind = 'inline-style' | 'raw-hex' | 'token-def' | 'utility-class';

export interface FileInput {
  /** Repo-root-relative POSIX path, e.g. 'src/web/operator/chat.tsx'. */
  readonly path: string;
  readonly content: string;
}

export interface StyleViolation {
  readonly path: string;
  readonly line: number;
  readonly kind: StyleViolationKind;
  readonly detail: string;
}

/** The governed design namespace: exempt from (a)(b)(c); (d) still applies. */
const DESIGN_PREFIX = 'src/web/design/';

/**
 * Files allowed to carry inline `<style>` + raw hex (a)(b): the pre-auth
 * string-templated surface and the HTML-email generators, where external CSS
 * does not apply and literal colors are unavoidable. NOT exempt from (c)/(d).
 */
const STYLE_EXEMPT: ReadonlySet<string> = new Set([
  'src/web/auth/routes.tsx',
  'src/web/auth/flows.ts',
  'src/web/auth/invite-email.ts',
  'src/web/marketing/beta-interest.ts',
]);

/**
 * PRE-MIGRATION utility-class allow-list (plan 05 Phase 0). Every page that
 * still uses Tailwind utilities today. This list SHRINKS as Phase 1+ migrates
 * each page to library components + anchor classes; a migrated page is REMOVED
 * from here and must then be utility-free. NEW code (notably
 * src/web/design/components/**) is intentionally absent — utilities there fail.
 */
const UTILITY_ALLOWLIST: ReadonlySet<string> = new Set([
  'src/web/admin/console.tsx',
  'src/web/auth/accept-invite.tsx',
  'src/web/design/shell.tsx',
  'src/web/factory/intake.tsx',
  'src/web/onboarding/routes.tsx',
  'src/web/operator/analyst.tsx',
  'src/web/operator/audit-chain.tsx',
  'src/web/operator/chat.tsx',
  'src/web/operator/customers.tsx',
  // dashboard.tsx + review-queue.tsx migrated off utilities (plan 05 Phase-1
  // Slice 2) — removed from the allow-list; they must now be utility-free.
  'src/web/operator/integrations.tsx',
  'src/web/operator/notifications.tsx',
  'src/web/operator/public-profile.tsx',
  'src/web/operator/roles.tsx',
  'src/web/operator/settings.tsx',
  'src/web/operator/team.tsx',
  'src/web/operator/tickets.tsx',
  'src/web/operator/views.tsx',
  'src/web/operator/witness-inbox.tsx',
  'src/web/public/booking.tsx',
  'src/web/public/profile.tsx',
  'src/web/saas/onboarding.tsx',
  'src/web/saas/signup.tsx',
]);

function isDesign(path: string): boolean {
  return path.startsWith(DESIGN_PREFIX);
}

/** 1-based line number of a character index. */
function lineAt(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i += 1) {
    if (content[i] === '\n') line += 1;
  }
  return line;
}

const INLINE_STYLE_RE = /<style[\s>]/g;
const RAW_HEX_RE = /#[0-9a-fA-F]{6}\b/g;
// A design token DEFINITION (`:root {` or a `--color-*/--font-*:` declaration).
// Deliberately narrow (only design-token-shaped custom properties) so a stray
// JS decrement or an unrelated `--foo` never false-fires.
const TOKEN_DEF_RE = /:root\b|--(?:color|font)-[a-z0-9-]+\s*:/g;

/**
 * Every value of a `class="..."` / `class='...'` / `class={...}` attribute. The
 * lookbehind excludes attributes that merely END in `class` (e.g.
 * `data-review-class="routine"`), which are data, not the class attribute.
 */
function classAttrValues(content: string): { value: string; index: number }[] {
  const re = /(?<![-\w])class=(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/g;
  const out: { value: string; index: number }[] = [];
  for (const m of content.matchAll(re)) {
    const value = m[1] ?? m[2] ?? m[3] ?? '';
    out.push({ value, index: m.index ?? 0 });
  }
  return out;
}

// --- Tailwind utility-class detection -------------------------------------
// A token is a utility if its variant-stripped base is a known standalone
// utility OR matches a Tailwind property-prefix grammar. Semantic component
// classes (rv-button, rv-review-item__source, message, empty-state) match
// none of these; a planted `flex` / `bg-stone-50` / `px-4` matches.

const STANDALONE_UTILITIES: ReadonlySet<string> = new Set([
  'flex',
  'grid',
  'block',
  'inline',
  'inline-block',
  'inline-flex',
  'inline-grid',
  'hidden',
  'table',
  'contents',
  'flow-root',
  'isolate',
  'static',
  'fixed',
  'absolute',
  'relative',
  'sticky',
  'italic',
  'not-italic',
  'underline',
  'overline',
  'line-through',
  'no-underline',
  'uppercase',
  'lowercase',
  'capitalize',
  'normal-case',
  'truncate',
  'antialiased',
  'subpixel-antialiased',
  'sr-only',
  'not-sr-only',
  'container',
]);

const UTILITY_PREFIX_RE = new RegExp(
  [
    '^-?(?:m|p)[trblxyse]?-', // margin / padding
    '^(?:w|h|min-w|min-h|max-w|max-h|size)-', // sizing
    '^(?:text|font|leading|tracking|indent|align|whitespace|break|list|decoration|placeholder)-', // typography
    '^(?:bg|from|via|to|border|rounded|ring|divide|outline|shadow|opacity|fill|stroke|accent|caret)-', // color/border/effects
    '^(?:flex|grid|gap|order|col|row|items|justify|content|self|place|basis|grow|shrink|space)-', // flex/grid
    '^(?:top|bottom|left|right|inset|z)-', // position
    '^(?:cursor|overflow|object|transition|duration|ease|delay|animate|transform|scale|rotate|translate|skew|origin|select|resize|appearance|columns|aspect|float|clear|pointer-events|will-change)-', // interactivity/misc
  ].join('|'),
);

function isUtilityToken(token: string): boolean {
  if (token.length === 0) return false;
  // Skip interpolation fragments from template-literal classes.
  if (token.includes('$') || token.includes('{') || token.includes('}') || token.includes('`')) {
    return false;
  }
  const colon = token.lastIndexOf(':');
  const base = colon >= 0 ? token.slice(colon + 1) : token;
  if (base.length === 0) return false;
  if (STANDALONE_UTILITIES.has(base)) return true;
  return UTILITY_PREFIX_RE.test(base);
}

/** The distinct utility tokens a file's class attributes contain. */
export function findUtilityClasses(content: string): string[] {
  const found = new Set<string>();
  for (const { value } of classAttrValues(content)) {
    for (const token of value.split(/\s+/)) {
      if (isUtilityToken(token)) found.add(token);
    }
  }
  return [...found];
}

/** Pure gate evaluation: the style-policy violations across `files`. */
export function runChecks(files: readonly FileInput[]): StyleViolation[] {
  const violations: StyleViolation[] = [];
  for (const file of files) {
    const design = isDesign(file.path);
    const styleExempt = design || STYLE_EXEMPT.has(file.path);

    if (!styleExempt) {
      for (const m of file.content.matchAll(INLINE_STYLE_RE)) {
        violations.push({
          path: file.path,
          line: lineAt(file.content, m.index ?? 0),
          kind: 'inline-style',
          detail: 'inline <style> is not allowed outside src/web/design/**',
        });
      }
      for (const m of file.content.matchAll(RAW_HEX_RE)) {
        violations.push({
          path: file.path,
          line: lineAt(file.content, m.index ?? 0),
          kind: 'raw-hex',
          detail: `raw hex ${m[0]} — use a var(--color-*) token; design tokens live in src/web/design/**`,
        });
      }
    }

    if (!design) {
      for (const m of file.content.matchAll(TOKEN_DEF_RE)) {
        violations.push({
          path: file.path,
          line: lineAt(file.content, m.index ?? 0),
          kind: 'token-def',
          detail: `design token/CSS defined outside src/web/design/** ('${m[0].trim()}')`,
        });
      }
    }

    if (!UTILITY_ALLOWLIST.has(file.path)) {
      const utilities = findUtilityClasses(file.content);
      if (utilities.length > 0) {
        const idx = file.content.indexOf('class=');
        violations.push({
          path: file.path,
          line: idx >= 0 ? lineAt(file.content, idx) : 1,
          kind: 'utility-class',
          detail: `utility class(es) not allowed here: ${utilities.slice(0, 8).join(', ')}`,
        });
      }
    }
  }
  return violations;
}

// --- thin main(): walk src/web from disk ----------------------------------

function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../');
}

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSourceFiles(p));
    else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) out.push(p);
  }
  return out;
}

export function loadWebFiles(root = repoRoot()): FileInput[] {
  const webRoot = resolve(root, 'src/web');
  return collectSourceFiles(webRoot).map((abs) => ({
    path: relative(root, abs).split('\\').join('/'),
    content: readFileSync(abs, 'utf8'),
  }));
}

function main(): void {
  const violations = runChecks(loadWebFiles());
  for (const v of violations) {
    process.stdout.write(`[FAIL] ${v.kind} ${v.path}:${v.line} - ${v.detail}\n`);
  }
  if (violations.length > 0) {
    process.stdout.write(`\ncheck-style-policy: ${violations.length} violation(s)\n`);
    process.exit(1);
  }
  process.stdout.write('check-style-policy: no violations\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
