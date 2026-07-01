// busy-week — dense recent activity (plan 04, Phase 3).
//
// Models a tenant slammed over the last week: a burst of inbound SMS across the
// most recent 7 days, each producing a PENDING send_sms_reply the operator has
// not yet cleared — so the review queue is deep and recent. Contrast with
// long-tail-history (spread over 180 days): busy-week concentrates everything
// in {0..6} days ago, exercising the "high pending-action count / recent-window"
// operator view and the analyst throughput projection's short window.

import { registerSeedGenerator } from '../registry.js';
import type { SeedContext, SeedGenerator, SeedTenantResult } from '../types.js';
import {
  archetypeService,
  buildPersona,
  seedAction,
  seedInboundSms,
  seedPhoneCustomer,
} from './shared.js';

const GENERATOR_ID = 'busy-week';

// Dense: two contacts per recent day, last 7 days.
const RECENT_DAYS = [0, 1, 2, 3, 4, 5, 6] as const;
const CONTACTS_PER_DAY = 2;

async function seed(ctx: SeedContext): Promise<SeedTenantResult> {
  const counts = {
    customers: 0,
    customersCreated: 0,
    customersDeduped: 0,
    messages: 0,
    actions: 0,
    pendingActions: 0,
  };

  let personaIndex = 0;
  for (const daysAgo of RECENT_DAYS) {
    for (let c = 0; c < CONTACTS_PER_DAY; c += 1) {
      const persona = buildPersona(ctx, GENERATOR_ID, personaIndex);
      const service = archetypeService(ctx, personaIndex);
      personaIndex += 1;

      const customer = await seedPhoneCustomer(ctx, persona, daysAgo);
      counts.customers += 1;
      counts[customer.created ? 'customersCreated' : 'customersDeduped'] += 1;

      await seedInboundSms(ctx, persona, {
        body: `Can someone come out for ${service}? Kind of urgent.`,
        daysAgo,
        seq: c,
      });
      counts.messages += 1;

      // PENDING — the operator hasn't cleared it. High recent queue depth.
      await seedAction(ctx, {
        customerId: customer.customerId,
        actionType: 'send_sms_reply',
        disposition: 'pending',
        reviewClass: 'standard',
        daysAgo,
        payload: {
          to: persona.phoneE164,
          body: `We can help with ${service}. What's the address and best time today?`,
        },
      });
      counts.actions += 1;
      counts.pendingActions += 1;
    }
  }

  return { tenantId: ctx.target.tenantId, generatorId: GENERATOR_ID, counts };
}

const generator: SeedGenerator = {
  id: GENERATOR_ID,
  describe: 'Dense recent activity (last 7 days) with a high pending-action count.',
  seed,
};

registerSeedGenerator(generator);

export default generator;
