// Inventory / delta guard for the design-system shell refactor (plan 05).
//
// PRE-MIGRATION census (Phase 0, verified before the refactor):
//   - 28 Tailwind-styled page components across 22 files each declared their
//     own <html><head><body> and pulled `https://cdn.tailwindcss.com`
//     (28 occurrences) + an htmx CDN tag (14 `unpkg.com/htmx.org@…` tags,
//     split @1.9.10 / @2.0.3 per page).
//   - Plus a handful of UNSTYLED error/fragment <html> components that never
//     loaded Tailwind, and the string-templated pre-auth layout in
//     auth/routes.tsx.
//
// POST-MIGRATION invariants (Phase 1, asserted below):
//   - The Tailwind CDN tag and the htmx CDN tag exist in EXACTLY ONE file:
//     src/web/design/shell.tsx (centralized).
//   - The only files that still contain a raw `<html lang="en">` are the
//     canonical Shell, the deliberately-separate pre-auth surface
//     (auth/routes.tsx), and the intentionally-UNSTYLED error/fragment
//     surfaces that a zero-pixel refactor must not restyle. No styled page
//     slipped through.
//   - Each migrated page preserves its OWN htmx version via the `htmx` prop
//     (versions stay split per-page; Phase 2 unifies them).

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const WEB_ROOT = join(process.cwd(), 'src', 'web');

function collectTsx(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsx(p));
    else if (entry.name.endsWith('.tsx')) out.push(p);
  }
  return out;
}

const files = collectTsx(WEB_ROOT);
function read(rel: string): string {
  return readFileSync(join(process.cwd(), rel), 'utf8');
}
function relPosix(abs: string): string {
  return relative(process.cwd(), abs).split('\\').join('/');
}
function filesContaining(needle: string): string[] {
  return files
    .filter((f) => readFileSync(f, 'utf8').includes(needle))
    .map(relPosix)
    .sort();
}

const SHELL = 'src/web/design/shell.tsx';

// Files allowed to still carry a raw <html lang="en">: the canonical shell,
// the pre-auth surface, and the intentionally-unstyled error/fragment pages
// (they load no Tailwind today; routing them through the always-Tailwind Shell
// would restyle them, which a zero-pixel refactor forbids).
const HTML_ALLOWLIST = [
  'src/web/auth/routes.tsx',
  'src/web/design/shell.tsx',
  'src/web/operator/analyst.tsx',
  'src/web/operator/audit-chain.tsx',
  'src/web/operator/customers.tsx',
  'src/web/operator/public-profile.tsx',
  'src/web/operator/settings.tsx',
  'src/web/public/booking.tsx',
  'src/web/public/profile.tsx',
].sort();

describe('design-shell inventory (Phase-0 → Phase-1 delta)', () => {
  it('Tailwind Play CDN is centralized to shell.tsx only', () => {
    expect(filesContaining('cdn.tailwindcss.com')).toEqual([SHELL]);
    // and exactly once within the shell
    const shellSrc = read(SHELL);
    expect(shellSrc.split('cdn.tailwindcss.com').length - 1).toBe(1);
  });

  it('htmx CDN tag is centralized to shell.tsx only', () => {
    expect(filesContaining('unpkg.com/htmx')).toEqual([SHELL]);
  });

  it('only the shell, the pre-auth surface, and unstyled error pages keep a raw <html>', () => {
    expect(filesContaining('<html lang="en">')).toEqual(HTML_ALLOWLIST);
  });

  it('shell.tsx is the single home of the canonical <head>/<body>', () => {
    const shellSrc = read(SHELL);
    expect(shellSrc).toContain('<head>');
    expect(shellSrc).toContain('<body class=');
    expect(shellSrc).toContain('<title>{p.title}</title>');
  });

  it('each migrated page preserves its own htmx version via the Shell prop', () => {
    // file -> substrings that MUST appear (per-page htmx choice preserved).
    const expectations: Record<string, readonly string[]> = {
      'src/web/operator/dashboard.tsx': ['htmx="1.9.10"'],
      'src/web/operator/chat.tsx': ['htmx="2.0.3"'],
      'src/web/operator/notifications.tsx': ['htmx="1.9.10"'],
      'src/web/operator/witness-inbox.tsx': ['htmx={false}'],
      'src/web/operator/review-queue.tsx': ['htmx="2.0.3"'],
      'src/web/operator/team.tsx': ['htmx="1.9.10"'],
      'src/web/operator/audit-chain.tsx': ['htmx="1.9.10"'],
      'src/web/operator/roles.tsx': ['htmx={false}'],
      'src/web/operator/settings.tsx': ['htmx="1.9.10"'],
      'src/web/operator/public-profile.tsx': ['htmx="1.9.10"'],
      'src/web/operator/customers.tsx': ['htmx="2.0.3"'],
      // analyst.tsx: the standalone Analyst page is retired (GET redirects to
      // /operator/chat); only the saved-analysis permalink (ReportPage) remains.
      'src/web/operator/analyst.tsx': ['htmx={false}'],
      // multi-page files carry more than one htmx choice:
      'src/web/operator/integrations.tsx': ['htmx={false}'],
      'src/web/operator/tickets.tsx': ['htmx="2.0.3"', 'htmx={false}'],
      'src/web/public/booking.tsx': ['htmx={false}'],
      'src/web/public/profile.tsx': ['htmx={false}'],
      'src/web/auth/accept-invite.tsx': ['htmx={false}'],
      'src/web/onboarding/routes.tsx': ['htmx="2.0.3"'],
      'src/web/saas/signup.tsx': ['htmx={false}'],
      'src/web/saas/onboarding.tsx': ['htmx={false}'],
      'src/web/admin/console.tsx': ['htmx="2.0.3"'],
      'src/web/factory/intake.tsx': ['htmx={false}'],
    };
    for (const [file, needles] of Object.entries(expectations)) {
      const src = read(file);
      for (const needle of needles) {
        expect(src, `${file} must preserve ${needle}`).toContain(needle);
      }
    }
  });
});
