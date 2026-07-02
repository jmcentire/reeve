// Palette-token gate (design-system plan 05, Phase 3).
//
// Scans every server-rendered component under src/web and asserts that every
// Tailwind color utility resolves to an in-palette family (stone/emerald/amber/
// red/rose/sky, plus the white/black base surfaces). It FAILS if an off-palette
// family (slate/blue/indigo/gray/…) is re-introduced — the outliers the palette
// codification eliminated (plan §0). Layout utilities (text-sm, border-dashed)
// and arbitrary sizes (text-[11px]) are not colors and are ignored.

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveColorUtility, scanColorClasses } from '../../../src/web/design/tokens.js';

function collectTsx(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsx(p));
    else if (entry.name.endsWith('.tsx')) out.push(p);
  }
  return out;
}

const WEB_ROOT = join(process.cwd(), 'src', 'web');

describe('palette tokens — every color utility resolves to the palette', () => {
  it('no off-palette color utility exists anywhere in src/web', () => {
    const offenders: string[] = [];
    for (const file of collectTsx(WEB_ROOT)) {
      const src = readFileSync(file, 'utf8');
      for (const util of scanColorClasses(src)) {
        if (resolveColorUtility(util) === null) {
          offenders.push(`${relative(process.cwd(), file)}: ${util}`);
        }
      }
    }
    expect(offenders, `off-palette color utilities found:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('the guard is live: it rejects off-palette families and blesses in-palette ones', () => {
    // A re-introduced outlier must NOT resolve (this is what makes the scan bite).
    expect(resolveColorUtility('bg-slate-100')).toBeNull();
    expect(resolveColorUtility('text-slate-600')).toBeNull();
    expect(resolveColorUtility('bg-blue-100')).toBeNull();
    expect(resolveColorUtility('text-blue-800')).toBeNull();
    expect(resolveColorUtility('bg-indigo-500')).toBeNull();
    expect(resolveColorUtility('text-gray-700')).toBeNull();

    // In-palette utilities (incl. the sky the outliers normalized to) resolve.
    expect(resolveColorUtility('bg-sky-100')).not.toBeNull();
    expect(resolveColorUtility('text-sky-800')).not.toBeNull();
    expect(resolveColorUtility('text-sky-600')).not.toBeNull();
    expect(resolveColorUtility('text-stone-900')).not.toBeNull();
    expect(resolveColorUtility('bg-emerald-600')).not.toBeNull();
    expect(resolveColorUtility('bg-white')).not.toBeNull();
    expect(resolveColorUtility('text-white')).not.toBeNull();

    // Layout utilities and arbitrary values are not colors → null (ignored).
    expect(resolveColorUtility('text-sm')).toBeNull();
    expect(resolveColorUtility('border-dashed')).toBeNull();
    expect(resolveColorUtility('text-[11px]')).toBeNull();
  });
});
