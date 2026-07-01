// Seed-harness core types + the shard-agnostic target seam (plan 04, Phase 2).
//
// THE KEYSTONE. A generator never learns "which shard" or "which key" — it is
// handed a TenantTarget and asks it to resolve to a pool. Shard topology is a
// deployment concern that lives entirely behind the TargetResolver. The
// DEFAULT resolver routes through src/persistence/shard-resolver.ts
// (`resolveTenantPool`), which is TODAY the single control-plane pool for every
// tenant and TOMORROW a per-shard pool — same seam, no generator change. This
// is the SAME per-tenant boundary the standalone-shard topology track owns
// from the other side (kindex isolation-model decision c7e598d3e007 /
// standalone-shard mapping 58e0b7637c7b): we expose it and consume their
// resolver; we never hardcode shard/key logic in src/seed/**.

import type { Pool } from 'pg';
import type { TenantId } from '../domain/types.js';
import type { VerticalArchetype } from '../domain/vertical-catalog.js';
import { resolveTenantPool } from '../persistence/shard-resolver.js';
import type { Masker } from './mask.js';
import type { Rng } from './prng.js';

// Maps a tenant to the pool backing its business data. The default IS
// `resolveTenantPool` — the one documented place per-shard / per-key knowledge
// ever plugs in. A generator that needs a pool goes through a TenantTarget
// (below), never `getPool()` directly.
export type TargetResolver = (tenantId: TenantId) => Promise<Pool>;

// The default resolver — literally the shard-agnostic seam. Reference-identical
// to `resolveTenantPool` so the routing is provable, not merely wrapped.
export const defaultTargetResolver: TargetResolver = resolveTenantPool;

// A tenant plus a bound handle to resolve its pool. NOT a raw pool — holding a
// resolver (not a connection) is what keeps the seeder shard-agnostic and
// key-free (it asks the resolver for the target; it never holds keys).
export interface TenantTarget {
  readonly tenantId: TenantId;
  readonly resolve: () => Promise<Pool>;
}

// Build a TenantTarget. `resolver` defaults to the shard-agnostic seam; a
// future shard-aware resolver (topology track) is injected here without
// touching any generator.
export function makeTenantTarget(
  tenantId: TenantId,
  resolver: TargetResolver = defaultTargetResolver,
): TenantTarget {
  return { tenantId, resolve: () => resolver(tenantId) };
}

// Everything a generator needs. `now` is INJECTED (clock-injection contract;
// never a fake timer, never wall-clock inside a generator) so every temporal
// offset is computed relative to it and the corpus is reproducible.
export interface SeedContext {
  readonly rng: Rng;
  readonly now: Date;
  readonly mask: Masker;
  readonly archetype: VerticalArchetype;
  readonly target: TenantTarget;
}

// What one generator run reports back per tenant. `counts` is an open map so a
// generator can report whatever entities it produced without a schema change.
export interface SeedTenantResult {
  readonly tenantId: TenantId;
  readonly generatorId: string;
  readonly counts: Readonly<Record<string, number>>;
}

// A pluggable seeding algorithm. `describe` is operator-readable metadata (a
// field, mirroring role-catalog's `description`), not a method.
export interface SeedGenerator {
  readonly id: string;
  readonly describe: string;
  seed(ctx: SeedContext): Promise<SeedTenantResult>;
}

// The orchestrator's input (consumed by the corpus driver in the next slice).
export interface SeedCorpusSpec {
  readonly generatorId: string;
  readonly archetypeIds: readonly string[];
  readonly tenantCount: number;
  readonly masterSeed: string;
  readonly nowOverride?: Date;
  readonly targetResolver?: TargetResolver;
}

export interface SeedReport {
  readonly createdTenantIds: readonly TenantId[];
  readonly perTenant: readonly SeedTenantResult[];
}
