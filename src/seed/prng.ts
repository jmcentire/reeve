// Deterministic, string-seeded PRNG for the seed harness (plan 04, Phase 1).
//
// Why not Math.random: the whole harness contract is reproducibility — the
// SAME master seed produces the SAME corpus (same masked identities → same
// deduped customer rows) across runs, machines, and processes. Math.random is
// none of those. NO Math.random anywhere in src/seed/**.
//
// Construction: xfnv1a hashes the seed string to a 32-bit integer; mulberry32
// turns that into a fast, well-distributed float stream. Both are pure 32-bit
// integer arithmetic (Math.imul, shifts, `| 0`), so the sequence is identical
// on every V8 build — cross-process determinism by construction.
//
// Independent sub-streams: `rng.derive(label)` re-hashes `seed + label` into a
// fresh generator, so each generator / field / persona can draw from its own
// reproducible stream without one draw order perturbing another. Determinism
// is a property of the (seed, label) pair, never of call interleaving.

export interface Rng {
  // Float in [0, 1).
  next(): number;
  // Integer in [minInclusive, maxExclusive). Empty/inverted ranges return
  // minInclusive.
  int(minInclusive: number, maxExclusive: number): number;
  // Deterministic element of a non-empty array. Throws on empty input.
  pick<T>(items: readonly T[]): T;
  // A boolean true with probability `p` (default 0.5).
  bool(p?: number): boolean;
  // An independent, reproducible sub-stream keyed by `label`.
  derive(label: string): Rng;
}

// xfnv1a: FNV-1a over the string's char codes → unsigned 32-bit seed.
function hashSeed(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// mulberry32: 32-bit state PRNG. Returns a closure over its own state so two
// generators never share state.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Separator that cannot appear in a normal label, so `derive` keys never
// collide by string concatenation (US = ASCII unit separator).
const DERIVE_SEP = '␟';

export function makeRng(masterSeed: string): Rng {
  const gen = mulberry32(hashSeed(masterSeed));
  const rng: Rng = {
    next: () => gen(),
    int: (minInclusive, maxExclusive) => {
      const span = maxExclusive - minInclusive;
      if (span <= 0) return minInclusive;
      return minInclusive + Math.floor(gen() * span);
    },
    pick: (items) => {
      if (items.length === 0) {
        throw new Error('makeRng: pick() requires a non-empty array');
      }
      const item = items[Math.floor(gen() * items.length)];
      // noUncheckedIndexedAccess: index is in-bounds by construction above.
      return item as (typeof items)[number];
    },
    bool: (p = 0.5) => gen() < p,
    derive: (label) => makeRng(`${masterSeed}${DERIVE_SEP}${label}`),
  };
  return rng;
}
