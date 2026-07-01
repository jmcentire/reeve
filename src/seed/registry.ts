// Seed-generator registry (plan 04, Phase 2).
//
// "Pluggable seeding algorithms" mirror the settled registry shape from
// src/domain/role-catalog.ts (registerRole) and vertical-catalog.ts
// (registerVertical): a process-wide Map, dup-id throws, a test-only clear, a
// sorted list, and a by-id getter. Generators self-register at module load in
// the next slice (src/seed/generators/**); this module is the anchor. A
// bespoke abstraction would be wrong here — this is the established pattern.

import type { SeedGenerator } from './types.js';

const generators = new Map<string, SeedGenerator>();

// Register a generator. Throws on a duplicate id — two generator files sharing
// an id is a programmer error, consistent with registerRole/registerVertical.
export function registerSeedGenerator(generator: SeedGenerator): void {
  if (generators.has(generator.id)) {
    throw new Error(`seed-registry: generator '${generator.id}' already registered`);
  }
  generators.set(generator.id, generator);
}

// Exported for tests that reset registry state between runs (vitest
// isolate:false shares module state across files). Production code never calls
// this.
export function __test_clearSeedRegistry(): void {
  generators.clear();
}

// Every registered generator, sorted by id for deterministic iteration.
export function listSeedGenerators(): readonly SeedGenerator[] {
  return [...generators.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function getSeedGenerator(id: string): SeedGenerator | undefined {
  return generators.get(id);
}
