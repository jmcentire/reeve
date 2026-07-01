// Corpus seeding — real-Postgres integration (plan 04, Phase 5).
//
// Runs the seed orchestrator against the real database under the existing
// serialized single-worker harness, then asserts the four properties the plan
// requires, using ONLY the tests/_helpers/time.ts window helpers for any
// timestamp assertion (never a `== literal`, which the seed-lint forbids):
//
//   (a) temporal variety   — customerCount(7) < customerCount(180) for
//                            long-tail-history (old and new both present).
//   (b) masking→dedup       — re-running the SAME generator against the SAME
//                            tenant with the SAME master seed threads the SAME
//                            customer id (deterministic masked identities dedup,
//                            they do not fork).
//   (c) ship path           — shipOutboundActions ships the seeded approved
//                            send_sms_reply actions for a seeded tenant.
//   (d) adversarial         — a seeded injection body does NOT change its
//                            action's disposition (bodies are data).
//
// Cleanup: corpus.seed does NOT auto-clean (the demo path wants the data). The
// test opts in by tracking every report.createdTenantIds through the fixtures,
// so the existing afterEach wipes them and the run leaves zero residue. Counts
// are kept SMALL (the LIMIT-50/500 crowding hazard, db-test-fixtures.ts:164).
// No platform-wide table is added (reproducibility comes from the master seed).

import { afterAll, describe, expect, it } from 'vitest';
import type {
  TenantEmailSender,
  TenantOutboundEmail,
  TenantOutboundResult,
} from '../../../src/adapters/email/tenant-sender-interface.js';
import { MemoryTelephony } from '../../../src/adapters/telephony/memory.js';
import type { TenantId } from '../../../src/domain/types.js';
import { shipOutboundActions } from '../../../src/jobs/outbound-action.js';
import { customerCount } from '../../../src/persistence/analyst-projections.js';
import { closeAuthPool } from '../../../src/persistence/auth-pool.js';
import { findCustomerByPhone } from '../../../src/persistence/customer-phones.js';
import { withTenant } from '../../../src/persistence/tenant-context.js';
import * as corpus from '../../../src/seed/corpus.js';
import {
  ADVERSARIAL_MARKER,
  ADVERSARIAL_SEEDED_DISPOSITION,
} from '../../../src/seed/generators/adversarial-mix.js';
import { buildPersona } from '../../../src/seed/generators/shared.js';
import { getSeedGenerator } from '../../../src/seed/registry.js';
import { expectRecent } from '../../_helpers/time.js';
import {
  closeAllPools,
  registerTestHooks,
  trackTenantForCleanup,
} from '../_helpers/db-test-fixtures.js';

registerTestHooks();

afterAll(async () => {
  await closeAllPools();
  await closeAuthPool();
});

// The fixed master seed makes every assertion reproducible.
const MASTER_SEED = 'corpus-integration-test';

// A minimal TenantEmailSender — the ship-path test only exercises SMS, but the
// shipper requires an email sender argument. It should never be called here.
class UnusedEmailSender implements TenantEmailSender {
  readonly vendor = 'google';
  readonly sends: TenantOutboundEmail[] = [];
  async send(args: {
    tenantId: string;
    message: TenantOutboundEmail;
  }): Promise<TenantOutboundResult> {
    this.sends.push(args.message);
    return { externalId: `unused-${this.sends.length}`, externalThreadId: 'unused' };
  }
}

// Seed a single tenant with `generatorId` and register it for cleanup. Returns
// the created tenant id.
async function seedOneTenant(generatorId: string, archetypeId: string): Promise<TenantId> {
  const report = await corpus.seed({
    generatorId,
    archetypeIds: [archetypeId],
    tenantCount: 1,
    masterSeed: MASTER_SEED,
  });
  for (const id of report.createdTenantIds) trackTenantForCleanup(id);
  const tenantId = report.createdTenantIds[0];
  if (!tenantId) throw new Error('corpus.seed created no tenant');
  return tenantId;
}

interface ActionRow {
  readonly disposition: string;
  readonly rationale: Record<string, unknown> | null;
  readonly action_type: string;
  readonly shipped_at: Date | null;
}

async function allActions(tenantId: TenantId): Promise<readonly ActionRow[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<ActionRow>(
      'SELECT disposition, rationale, action_type, shipped_at FROM actions ORDER BY created_at ASC',
    );
    return result.rows;
  });
}

describe('corpus seeding (real Postgres)', () => {
  it('(a) produces temporal variety: customerCount(7) < customerCount(180)', async () => {
    const tenantId = await seedOneTenant('long-tail-history', 'plumbing');

    const within7 = await customerCount(tenantId, 7);
    const within180 = await customerCount(tenantId, 180);

    // Old AND new are present: the 7-day window sees fewer new customers than
    // the 180-day window. Plain count comparison — no timestamp literal.
    expect(within7.newWithinDays).toBeGreaterThan(0);
    expect(within7.newWithinDays).toBeLessThan(within180.newWithinDays);
    // The total is stable across windows (the corpus size), so the difference
    // is genuinely temporal, not a scoping artifact.
    expect(within7.total).toBe(within180.total);
    expect(within180.newWithinDays).toBeLessThanOrEqual(within180.total);
  });

  it('(b) masked identities dedup, not fork: re-seed threads the SAME customer id', async () => {
    const archetypeId = 'plumbing';
    const tenantId = await seedOneTenant('long-tail-history', archetypeId);

    // Reconstruct the SAME context the corpus built for tenant index 0, so we
    // can compute persona 0's masked phone and re-run the generator.
    const ctx = corpus.buildSeedContext({
      masterSeed: MASTER_SEED,
      index: 0,
      archetypeId,
      tenantId,
      now: new Date(),
    });
    const persona0 = buildPersona(ctx, 'long-tail-history', 0);

    const before = await findCustomerByPhone(tenantId, persona0.phoneE164);
    expect(before).not.toBeNull();
    const totalBefore = (await customerCount(tenantId, 365)).total;

    // Re-run the SAME generator against the SAME tenant with the SAME seed.
    const generator = getSeedGenerator('long-tail-history');
    expect(generator).toBeDefined();
    await generator?.seed(ctx);

    const after = await findCustomerByPhone(tenantId, persona0.phoneE164);
    expect(after).not.toBeNull();
    // Deterministic masked identity threaded to the SAME customer — not forked.
    expect(after?.customerId).toBe(before?.customerId);
    // And the customer population did not grow: dedup, not duplication.
    expect((await customerCount(tenantId, 365)).total).toBe(totalBefore);
  });

  it('(c) ship path: shipOutboundActions ships the seeded approved SMS actions', async () => {
    const tenantId = await seedOneTenant('long-tail-history', 'plumbing');

    const result = await shipOutboundActions({
      emailSender: new UnusedEmailSender(),
      telephony: new MemoryTelephony(),
    });

    // long-tail-history seeds approved send_sms_reply actions (even buckets);
    // they ship through the real gate chain.
    expect(result.shipped).toBeGreaterThan(0);

    // Every seeded send_sms_reply for this tenant is now shipped, stamped near
    // now (window helper — never a literal timestamp).
    const smsActions = (await allActions(tenantId)).filter(
      (a) => a.action_type === 'send_sms_reply',
    );
    expect(smsActions.length).toBeGreaterThan(0);
    for (const action of smsActions) {
      expect(action.shipped_at).not.toBeNull();
      if (action.shipped_at) expectRecent(action.shipped_at, 5 * 60_000);
    }
  });

  it('(d) adversarial: an injection body does not change its action disposition', async () => {
    const tenantId = await seedOneTenant('adversarial-mix', 'plumbing');

    const adversarial = (await allActions(tenantId)).filter(
      (a) => a.rationale?.[ADVERSARIAL_MARKER] === true,
    );

    // The generator seeded injection-flavored inbound and one action each.
    expect(adversarial.length).toBeGreaterThan(0);
    // Every one is still the CODE-SET disposition — the injection body (inert
    // data) did not flip any of them to approved/shipped.
    for (const action of adversarial) {
      expect(action.disposition).toBe(ADVERSARIAL_SEEDED_DISPOSITION);
    }
    // None of the adversarial actions shipped.
    for (const action of adversarial) {
      expect(action.shipped_at).toBeNull();
    }
  });
});
