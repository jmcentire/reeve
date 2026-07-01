// Corpus orchestrator (plan 04, Phase 3).
//
// Drives one seeding run: for each tenant in the spec it creates an
// active/ready/active/healthy tenant (named from its archetype), makes it
// send-capable (provisionSeedTenant), optionally seeds a public-profile draft
// from the archetype, builds the per-tenant SeedContext, and invokes the chosen
// pluggable generator. It collects createdTenantIds + per-tenant results into a
// SeedReport.
//
// SHARD-AGNOSTIC (the KEYSTONE): the orchestrator never learns shard/key
// topology. Generators reach the DB only through the SeedContext's TenantTarget
// (whose resolver defaults to the shard-agnostic seam,
// shard-resolver.resolveTenantPool). A future per-shard resolver is injected
// via spec.targetResolver with ZERO generator change.
//
// DOES NOT clean up. The factory-demo path WANTS the data to persist; the
// integration test opts into cleanup by tracking report.createdTenantIds
// through the existing test fixtures. Reproducibility comes from the
// deterministic masterSeed, not from any platform-wide ledger table (the plan
// deliberately skips a seed_runs table in v1).

import type { TenantId } from '../domain/types.js';
import { getVertical } from '../domain/vertical-catalog.js';
import type { VerticalArchetype } from '../domain/vertical-catalog.js';
import { logger } from '../observability/logger.js';
import { seedPublicProfileFromVertical } from '../persistence/tenant-public-profile-seeder.js';
import { createTenant } from '../persistence/tenants.js';
// Side-effect import: registers all first-party generators before we resolve
// one by id. One import wires the whole set (the registry pattern).
import './generators/index.js';
import { makeMasker } from './mask.js';
import { type Rng, makeRng } from './prng.js';
import { provisionSeedTenant } from './provision.js';
import { getSeedGenerator } from './registry.js';
import {
  type SeedContext,
  type SeedCorpusSpec,
  type SeedReport,
  type SeedTenantResult,
  type TargetResolver,
  defaultTargetResolver,
  makeTenantTarget,
} from './types.js';

const FALLBACK_ARCHETYPE_ID = 'general_services';

// The per-tenant deterministic RNG. Derived from the master seed + a STABLE
// per-tenant label (index + archetype), so re-running the same spec produces
// the same masked identities for the i-th tenant — the root of dedup-stable
// reproducibility. Independent of `now`, so identity determinism never depends
// on wall-clock. Exported so a test can reconstruct a tenant's context and
// assert dedup-threading (same customer id on re-seed).
export function deriveTenantRng(masterSeed: string, index: number, archetypeId: string): Rng {
  return makeRng(masterSeed).derive(`tenant:${index}:${archetypeId}`);
}

function resolveArchetype(archetypeId: string): VerticalArchetype {
  const archetype = getVertical(archetypeId) ?? getVertical(FALLBACK_ARCHETYPE_ID);
  if (!archetype) {
    throw new Error(`corpus: vertical catalog is missing the '${FALLBACK_ARCHETYPE_ID}' fallback`);
  }
  return archetype;
}

export interface BuildSeedContextArgs {
  readonly masterSeed: string;
  readonly index: number;
  readonly archetypeId: string;
  readonly tenantId: TenantId;
  readonly now: Date;
  readonly resolver?: TargetResolver;
}

// Assemble the SeedContext a generator runs against. Exported so both the
// orchestrator and the integration test build contexts the same way (the test
// rebuilds a tenant's context to prove re-seed dedup).
export function buildSeedContext(args: BuildSeedContextArgs): SeedContext {
  const rng = deriveTenantRng(args.masterSeed, args.index, args.archetypeId);
  return {
    rng,
    now: args.now,
    mask: makeMasker(rng),
    archetype: resolveArchetype(args.archetypeId),
    target: makeTenantTarget(args.tenantId, args.resolver ?? defaultTargetResolver),
  };
}

// Run one seeding pass. Returns the created tenant ids (for cleanup opt-in) and
// the per-tenant generator results.
export async function seed(spec: SeedCorpusSpec): Promise<SeedReport> {
  const generator = getSeedGenerator(spec.generatorId);
  if (!generator) {
    throw new Error(`corpus: no seed generator registered for id '${spec.generatorId}'`);
  }
  const now = spec.nowOverride ?? new Date();
  const resolver = spec.targetResolver ?? defaultTargetResolver;
  const archetypeIds =
    spec.archetypeIds.length > 0 ? spec.archetypeIds : ([FALLBACK_ARCHETYPE_ID] as const);

  const createdTenantIds: TenantId[] = [];
  const perTenant: SeedTenantResult[] = [];

  for (let i = 0; i < spec.tenantCount; i += 1) {
    const archetypeId = archetypeIds[i % archetypeIds.length] ?? FALLBACK_ARCHETYPE_ID;
    const archetype = resolveArchetype(archetypeId);

    const tenant = await createTenant({
      name: `${archetype.label} (seed ${i})`,
      status: 'active',
      // Mirror createTestTenant: fully wired so the per-tenant authority gate
      // does not block the corpus's shippable actions.
      provisioningState: 'ready',
      billingState: 'active',
      securityState: 'healthy',
    });
    createdTenantIds.push(tenant.id);

    await provisionSeedTenant(tenant.id);

    // Optional: seed a public-profile draft from the archetype (idempotent).
    // Best-effort — a slug-allocation failure must not abort the corpus run.
    try {
      await seedPublicProfileFromVertical(tenant.id, archetype.id, {
        recordFallbackTicket: false,
      });
    } catch (err) {
      logger.warn(
        {
          tenantId: tenant.id,
          archetypeId: archetype.id,
          err: err instanceof Error ? err.message : String(err),
        },
        'corpus: public-profile seed failed; continuing',
      );
    }

    const ctx = buildSeedContext({
      masterSeed: spec.masterSeed,
      index: i,
      archetypeId: archetype.id,
      tenantId: tenant.id,
      now,
      resolver,
    });
    const result = await generator.seed(ctx);
    perTenant.push(result);
    logger.info(
      { tenantId: tenant.id, generatorId: generator.id, counts: result.counts },
      'corpus: seeded tenant',
    );
  }

  return { createdTenantIds, perTenant };
}
