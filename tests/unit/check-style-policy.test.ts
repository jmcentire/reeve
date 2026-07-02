// Unit tests for the Zen-Garden where-rules gate (plan 05, Phase 0). The core
// `runChecks(files)` is pure (no I/O): give it synthetic files, get violations.
// Proves the gate BITES on each forbidden pattern and stays quiet on the
// allow-listed / governed cases — the same policy `make style-check` enforces
// over the real tree.

import { describe, expect, it } from 'vitest';
import {
  type FileInput,
  findUtilityClasses,
  runChecks,
} from '../../ops/scripts/check-style-policy.js';

const cleanComponent: FileInput = {
  path: 'src/web/design/components/button.tsx',
  content: '<button class="rv-button" data-variant="primary">Approve</button>',
};

describe('findUtilityClasses', () => {
  it('flags Tailwind utilities, not semantic component classes', () => {
    expect(findUtilityClasses('<div class="flex px-4 bg-stone-50">')).toEqual(
      expect.arrayContaining(['flex', 'px-4', 'bg-stone-50']),
    );
    expect(findUtilityClasses('<div class="rv-review-item__source empty-state message">')).toEqual(
      [],
    );
  });

  it('strips variants (hover:/focus:/sm:) before classifying', () => {
    expect(findUtilityClasses('<a class="hover:bg-stone-100 focus:underline">')).toEqual(
      expect.arrayContaining(['hover:bg-stone-100', 'focus:underline']),
    );
  });
});

describe('runChecks', () => {
  it('passes a clean design component', () => {
    expect(runChecks([cleanComponent])).toEqual([]);
  });

  it('bites a utility class planted in a design component', () => {
    const v = runChecks([
      {
        path: 'src/web/design/components/button.tsx',
        content: '<button class="rv-button flex">x</button>',
      },
    ]);
    expect(v.map((x) => x.kind)).toContain('utility-class');
  });

  it('bites a raw hex in non-design markup', () => {
    const v = runChecks([
      { path: 'src/web/operator/dashboard.tsx', content: 'const c = "#1c1917";' },
    ]);
    expect(v.map((x) => x.kind)).toContain('raw-hex');
  });

  it('bites an inline <style> in non-design markup', () => {
    const v = runChecks([
      { path: 'src/web/operator/dashboard.tsx', content: '<style>.x{}</style>' },
    ]);
    expect(v.map((x) => x.kind)).toContain('inline-style');
  });

  it('bites a design-token definition outside design/', () => {
    const v = runChecks([
      {
        path: 'src/web/operator/dashboard.tsx',
        content: ':root { --color-neutral-900: #000000; }',
      },
    ]);
    const kinds = v.map((x) => x.kind);
    expect(kinds).toContain('token-def');
  });

  it('does NOT flag a utility class on an allow-listed Tailwind page', () => {
    // settings.tsx is still on the pre-migration allow-list (dashboard.tsx +
    // review-queue.tsx were removed once they migrated to the .rv-* library).
    const v = runChecks([
      {
        path: 'src/web/operator/settings.tsx',
        content: '<main class="mx-auto flex px-4">x</main>',
      },
    ]);
    expect(v.map((x) => x.kind)).not.toContain('utility-class');
  });

  it('does NOT flag raw hex / inline style in an allow-listed email file', () => {
    const v = runChecks([
      {
        path: 'src/web/auth/flows.ts',
        content: '<body style="color:#1c1917"><style>a{color:#14392a}</style>',
      },
    ]);
    expect(v).toEqual([]);
  });

  it('does NOT flag raw hex inside the governed design namespace', () => {
    const v = runChecks([
      { path: 'src/web/design/tokens.ts', content: "50: '#fafaf9'," },
      { path: 'src/web/design/emit-css.ts', content: 'lines.push(":root {");' },
    ]);
    expect(v).toEqual([]);
  });
});
