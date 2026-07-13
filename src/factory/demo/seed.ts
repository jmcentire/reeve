// Deterministic demo seeding (plan 06, Phase 3).
//
// Seeds an ALREADY-MINTED demo tenant (provision.ts creates it first) with a
// small, realistic, DETERMINISTIC corpus so the user can actually exercise the
// new module. It reuses the seed harness exported from src/seed/corpus.ts —
// buildSeedContext + the registered generators — rather than the top-level
// seed() ORCHESTRATOR, because that orchestrator mints its OWN tenants; here the
// demo tenant already exists and we seed INTO it.
//
// Determinism: a FIXED master seed + the same generator + the same archetype +
// an injected clock ⇒ the demo always shows the same data. Counts are kept
// small (the default 'cold-start' generator is the minimal empty-state corpus).

import type { TenantId } from '../../domain/types.js';
import { logger } from '../../observability/logger.js';
import { buildSeedContext } from '../../seed/corpus.js';
// Side-effect import: registers all first-party generators before we resolve
// one by id (the same "import for registration" shape corpus.ts uses).
import '../../seed/generators/index.js';
import { getSeedGenerator } from '../../seed/registry.js';
import type { SeedTenantResult } from '../../seed/types.js';

// Fixed master seed → reproducible demo data for every provisioned demo.
export const DEMO_MASTER_SEED = 'reeve-factory-demo:v1';
// The minimal deterministic corpus (one recent inquiry + one pending reply).
export const DEFAULT_DEMO_GENERATOR = 'cold-start';
// The flagship demo vertical is Texas-based HVAC (Jeremy, 2026-07-08).
export const DEFAULT_DEMO_ARCHETYPE = 'hvac';

export interface SeedDemoOptions {
  // Which registered seed generator to run. Default: the minimal 'cold-start'.
  readonly generatorId?: string;
  // Override the fixed master seed (tests). Default: DEMO_MASTER_SEED.
  readonly masterSeed?: string;
  // Injected clock so temporal offsets are reproducible. Default: now.
  readonly now?: Date;
}

// Seed the demo tenant deterministically. Returns the generator's per-tenant
// result (entity counts) for observability.
export async function seedDemo(
  demoTenantId: TenantId,
  archetype: string = DEFAULT_DEMO_ARCHETYPE,
  options: SeedDemoOptions = {},
): Promise<SeedTenantResult> {
  const generatorId = options.generatorId ?? DEFAULT_DEMO_GENERATOR;
  const generator = getSeedGenerator(generatorId);
  if (!generator) {
    throw new Error(`seedDemo: no seed generator registered for id '${generatorId}'`);
  }
  const ctx = buildSeedContext({
    masterSeed: options.masterSeed ?? DEMO_MASTER_SEED,
    index: 0,
    archetypeId: archetype,
    tenantId: demoTenantId,
    now: options.now ?? new Date(),
  });
  const result = await generator.seed(ctx);
  logger.info(
    { demoTenantId, generatorId, counts: result.counts },
    'factory-demo: seeded demo tenant',
  );
  return result;
}
