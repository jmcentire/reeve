// cold-start — a freshly-onboarded tenant (plan 04, Phase 3).
//
// The empty-state corpus: a tenant that just signed up, with almost nothing in
// it — one recent inbound and a single pending reply. Exercises the operator
// UI's empty/near-empty states and proves the harness scales DOWN as cleanly as
// it scales up (the same production paths, just very few rows). Deliberately no
// payments and no historical spread — that is what makes it "cold."

import { registerSeedGenerator } from '../registry.js';
import type { SeedContext, SeedGenerator, SeedTenantResult } from '../types.js';
import {
  archetypeService,
  buildPersona,
  seedAction,
  seedInboundSms,
  seedPhoneCustomer,
} from './shared.js';

const GENERATOR_ID = 'cold-start';

async function seed(ctx: SeedContext): Promise<SeedTenantResult> {
  const persona = buildPersona(ctx, GENERATOR_ID, 0);
  const service = archetypeService(ctx, 0);

  // A single, very recent inquiry (today) — the tenant's first contact.
  const customer = await seedPhoneCustomer(ctx, persona, 0);
  await seedInboundSms(ctx, persona, {
    body: `Hi! Just found you — do you do ${service}?`,
    daysAgo: 0,
    seq: 0,
  });
  await seedAction(ctx, {
    customerId: customer.customerId,
    actionType: 'send_sms_reply',
    disposition: 'pending',
    reviewClass: 'standard',
    daysAgo: 0,
    payload: {
      to: persona.phoneE164,
      body: `Yes we do ${service}! Tell me a bit about what you need.`,
    },
  });

  return {
    tenantId: ctx.target.tenantId,
    generatorId: GENERATOR_ID,
    counts: {
      customers: 1,
      customersCreated: customer.created ? 1 : 0,
      customersDeduped: customer.created ? 0 : 1,
      messages: 1,
      actions: 1,
      pendingActions: 1,
      payments: 0,
    },
  };
}

const generator: SeedGenerator = {
  id: GENERATOR_ID,
  describe: 'Freshly-onboarded tenant with minimal rows (empty-state exercise).',
  seed,
};

registerSeedGenerator(generator);

export default generator;
