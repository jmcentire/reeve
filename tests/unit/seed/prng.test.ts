// Deterministic PRNG. The whole harness leans on reproducibility, so these
// tests pin: same seed → same sequence; different seed → different; derived
// sub-streams are independent AND reproducible; helpers stay in-range.

import { describe, expect, it } from 'vitest';
import { makeRng } from '../../../src/seed/prng.js';

function sequence(seed: string, n: number): number[] {
  const rng = makeRng(seed);
  return Array.from({ length: n }, () => rng.next());
}

describe('makeRng', () => {
  it('same seed → identical sequence (cross-instance determinism)', () => {
    expect(sequence('master-v1', 16)).toEqual(sequence('master-v1', 16));
  });

  it('different seed → different sequence', () => {
    expect(sequence('master-v1', 16)).not.toEqual(sequence('master-v2', 16));
  });

  it('next() stays in [0, 1)', () => {
    const rng = makeRng('range');
    for (let i = 0; i < 1000; i++) {
      const v = rng.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it('int(min, max) stays in [min, max)', () => {
    const rng = makeRng('ints');
    for (let i = 0; i < 1000; i++) {
      const v = rng.int(5, 9);
      expect(v).toBeGreaterThanOrEqual(5);
      expect(v).toBeLessThan(9);
      expect(Number.isInteger(v)).toBe(true);
    }
  });

  it('int() returns min for an empty/inverted range', () => {
    const rng = makeRng('empty');
    expect(rng.int(7, 7)).toBe(7);
    expect(rng.int(9, 3)).toBe(9);
  });

  it('pick() returns an element and throws on empty', () => {
    const rng = makeRng('pick');
    const items = ['a', 'b', 'c'] as const;
    for (let i = 0; i < 50; i++) {
      expect(items).toContain(rng.pick(items));
    }
    expect(() => rng.pick([])).toThrow(/non-empty/);
  });

  it('derive(label) is reproducible and independent of the parent stream', () => {
    // Reproducible: same (seed, label) → same sub-sequence, regardless of how
    // much the parent stream was drawn first.
    const a = makeRng('m');
    const b = makeRng('m');
    b.next(); // perturb b's parent stream
    b.next();
    expect(sequenceOf(a.derive('emails'), 8)).toEqual(sequenceOf(b.derive('emails'), 8));

    // Independent: two different labels yield different streams.
    const r = makeRng('m');
    expect(sequenceOf(r.derive('emails'), 8)).not.toEqual(sequenceOf(r.derive('phones'), 8));
  });
});

function sequenceOf(rng: ReturnType<typeof makeRng>, n: number): number[] {
  return Array.from({ length: n }, () => rng.next());
}
