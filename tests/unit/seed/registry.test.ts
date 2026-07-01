// Seed-generator registry. Mirrors the role-catalog registry test shape:
// dup-id throws, listing is sorted, get resolves, clear resets.

import { afterEach, describe, expect, it } from 'vitest';
import {
  __test_clearSeedRegistry,
  getSeedGenerator,
  listSeedGenerators,
  registerSeedGenerator,
} from '../../../src/seed/registry.js';
import type { SeedGenerator } from '../../../src/seed/types.js';

function stubGenerator(id: string): SeedGenerator {
  return {
    id,
    describe: `stub generator ${id}`,
    seed: async () => ({ tenantId: 'unused' as never, generatorId: id, counts: {} }),
  };
}

describe('seed registry', () => {
  afterEach(() => {
    __test_clearSeedRegistry();
  });

  it('registers and retrieves a generator by id', () => {
    const gen = stubGenerator('busy-week');
    registerSeedGenerator(gen);
    expect(getSeedGenerator('busy-week')).toBe(gen);
  });

  it('throws on a duplicate id', () => {
    registerSeedGenerator(stubGenerator('dup'));
    expect(() => registerSeedGenerator(stubGenerator('dup'))).toThrow(/already registered/);
  });

  it('lists generators sorted by id', () => {
    registerSeedGenerator(stubGenerator('long-tail-history'));
    registerSeedGenerator(stubGenerator('adversarial-mix'));
    registerSeedGenerator(stubGenerator('cold-start'));
    expect(listSeedGenerators().map((g) => g.id)).toEqual([
      'adversarial-mix',
      'cold-start',
      'long-tail-history',
    ]);
  });

  it('returns undefined for an unknown id', () => {
    expect(getSeedGenerator('nope')).toBeUndefined();
  });

  it('clears registry state', () => {
    registerSeedGenerator(stubGenerator('x'));
    __test_clearSeedRegistry();
    expect(listSeedGenerators()).toEqual([]);
  });
});
