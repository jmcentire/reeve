// WCAG contrast engine + gate proof (design-system plan 05, Phase 5).
//
// Two things are proven here:
//   1. The math matches WCAG reference ratios (black/white = 21:1; a known
//      high-contrast pair stone-50/stone-900; a deliberately-failing light-on-
//      light pair amber-50/amber-200).
//   2. The GATE actually bites: a SEEDED bad ColorPair (in a test fixture, not
//      a real contract) makes runChecks report a soundness failure, and a
//      SEEDED conformance drift makes it report a conformance failure — while
//      the REAL contract registry stays green (soundness + conformance).

import { beforeAll, describe, expect, it } from 'vitest';
import {
  runChecks,
  runConformance,
  runSoundness,
} from '../../../ops/scripts/check-design-contrast.js';
import { renderAllContracts } from '../../../ops/scripts/design-render.js';
import { contractRegistry } from '../../../src/web/design/contracts/index.js';
import type { ComponentContract } from '../../../src/web/design/rules.js';
import {
  WCAG_AA,
  contrastRatio,
  relativeLuminance,
  resolveTokenHex,
} from '../../../src/web/design/rules.js';

const stone50 = resolveTokenHex({ role: 'neutral', shade: 50 }) ?? '';
const stone900 = resolveTokenHex({ role: 'neutral', shade: 900 }) ?? '';

describe('WCAG contrast math', () => {
  it('black/white is exactly 21:1', () => {
    expect(relativeLuminance('#ffffff')).toBeCloseTo(1, 6);
    expect(relativeLuminance('#000000')).toBeCloseTo(0, 6);
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
  });

  it('is symmetric (order of the two colors does not matter)', () => {
    expect(contrastRatio(stone50, stone900)).toBeCloseTo(contrastRatio(stone900, stone50), 10);
  });

  it('stone-50 on stone-900 is a known high-contrast pair (~16.7:1)', () => {
    const ratio = contrastRatio(stone50, stone900);
    expect(ratio).toBeGreaterThan(16);
    expect(ratio).toBeLessThan(17.5);
  });

  it('amber-50 on amber-200 FAILS AA (deliberately light-on-light)', () => {
    const res = WCAG_AA.evaluate({
      bg: { role: 'warning', shade: 50 },
      fg: { role: 'warning', shade: 200 },
      text: 'normal',
    });
    expect(res.ok).toBe(false);
    expect(res.ratio).toBeLessThan(3);
    expect(res.threshold).toBe(4.5);
  });

  it('applies the right AA threshold per text class', () => {
    expect(WCAG_AA.threshold('normal')).toBe(4.5);
    expect(WCAG_AA.threshold('large')).toBe(3);
    expect(WCAG_AA.threshold('ui')).toBe(3);
  });

  it('fails closed when a token does not resolve', () => {
    const res = WCAG_AA.evaluate({ bg: { role: 'neutral', shade: 999 }, fg: { base: 'black' } });
    expect(res.unresolved).toBe(true);
    expect(res.ok).toBe(false);
  });
});

describe('design-contrast gate catches a seeded violation', () => {
  it('flags a SEEDED bad ColorPair as a soundness failure', () => {
    // Light stone-300 text on a white surface: ~1.5:1, well under AA 4.5.
    const badContract: ComponentContract = {
      id: 'seed-bad',
      file: 'tests/unit/web/contrast-engine.test.ts',
      root: {
        selector: '#seed-bad',
        pair: { bg: { base: 'white' }, fg: { role: 'neutral', shade: 300 }, text: 'normal' },
      },
    };
    const checks = runSoundness([badContract]);
    const fail = checks.find((c) => c.status === 'fail');
    expect(fail, 'the seeded bad pair must produce a soundness failure').toBeDefined();
    expect(fail?.detail).toContain('<');
  });

  it('flags a SEEDED conformance drift (undeclared color) as a failure', () => {
    const contract: ComponentContract = {
      id: 'seed-drift',
      file: 'tests/unit/web/contrast-engine.test.ts',
      root: {
        selector: '#seed-drift',
        // Declares only white + stone-900; markup emits an undeclared rose.
        pair: { bg: { base: 'white' }, fg: { role: 'neutral', shade: 900 } },
      },
    };
    const rendered = new Map<string, string>([
      ['seed-drift', '<div id="seed-drift"><span class="text-rose-700">x</span></div>'],
    ]);
    const checks = runConformance([contract], rendered);
    const fail = checks.find((c) => c.status === 'fail');
    expect(fail, 'undeclared text-rose-700 must fail conformance').toBeDefined();
    expect(fail?.detail).toContain('text-rose-700');
  });

  it('runChecks surfaces the seeded soundness violation end-to-end', () => {
    const badContract: ComponentContract = {
      id: 'seed-bad-2',
      file: 'tests/unit/web/contrast-engine.test.ts',
      root: {
        selector: '#seed-bad-2',
        pair: { bg: { base: 'white' }, fg: { role: 'neutral', shade: 300 }, text: 'normal' },
      },
    };
    const rendered = new Map<string, string>([['seed-bad-2', '<div id="seed-bad-2"></div>']]);
    const checks = runChecks({ contracts: [badContract], rendered });
    expect(checks.some((c) => c.status === 'fail')).toBe(true);
  });
});

describe('the REAL contract registry is green', () => {
  let rendered: Map<string, string>;
  beforeAll(async () => {
    rendered = await renderAllContracts();
  });

  it('every real contract passes soundness AND conformance', () => {
    const checks = runChecks({ contracts: contractRegistry, rendered });
    const failures = checks.filter((c) => c.status === 'fail');
    expect(
      failures,
      `real registry has violations:\n${failures.map((f) => `${f.id} - ${f.detail}`).join('\n')}`,
    ).toEqual([]);
    // sanity: the gate actually evaluated something (not a vacuous pass).
    expect(checks.length).toBeGreaterThan(0);
  });
});
