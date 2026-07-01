// long-tail-history — the temporal-variety flagship generator (plan 04, Phase 3).
//
// Produces customers / messages / actions / payments spread across a wide
// backdate spectrum (daysAgo ∈ {0,1,3,7,30,90,180}) so the analyst window
// projections (customerCount, revenueSummary, actionThroughput) show OLD and
// NEW side by side — customerCount(7) < customerCount(180) by construction.
//
// HOW TEMPORAL VARIETY IS ACHIEVED (which rows are backdated, how):
//   * customers   — server-now() created_at, BACKDATED post-insert to the
//                   bucket's daysAgo via backdate.ts (TargetResolver path).
//   * messages    — born backdated via the ingest path's receivedAt.
//   * actions     — server-now() created_at, BACKDATED post-insert.
//   * payments    — backdated via upsertExternalPayment's occurred_at column.
//
// Both dedup spines are exercised: even buckets thread the PHONE path (SMS),
// odd buckets thread the EMAIL path. Every contact value is masked.

import { registerSeedGenerator } from '../registry.js';
import type { SeedContext, SeedGenerator, SeedTenantResult } from '../types.js';
import {
  archetypeService,
  buildPersona,
  seedAction,
  seedApprovedSmsReply,
  seedInboundEmail,
  seedInboundSms,
  seedPayment,
  seedPhoneCustomer,
} from './shared.js';

const GENERATOR_ID = 'long-tail-history';

// The temporal spectrum. Recent buckets fall inside the 7-day window; older
// ones only inside the 180-day window — the observable variety the flagship
// exists to demonstrate.
const DAYS_AGO_BUCKETS = [0, 1, 3, 7, 30, 90, 180] as const;

// Buckets that also get a succeeded payment, so revenueSummary shows revenue
// arriving across the timeline (recent AND old), not all at once.
const PAYMENT_BUCKETS = new Set<number>([1, 3, 30, 90]);

async function seed(ctx: SeedContext): Promise<SeedTenantResult> {
  const counts = {
    customers: 0,
    customersCreated: 0,
    customersDeduped: 0,
    messages: 0,
    actions: 0,
    approvedActions: 0,
    payments: 0,
  };

  for (let i = 0; i < DAYS_AGO_BUCKETS.length; i += 1) {
    const daysAgo = DAYS_AGO_BUCKETS[i] ?? 0;
    const persona = buildPersona(ctx, GENERATOR_ID, i);
    const service = archetypeService(ctx, i);

    if (i % 2 === 0) {
      // PHONE spine: SMS inbound + an APPROVED (shippable) SMS reply.
      const customer = await seedPhoneCustomer(ctx, persona, daysAgo);
      counts.customers += 1;
      counts[customer.created ? 'customersCreated' : 'customersDeduped'] += 1;
      await seedInboundSms(ctx, persona, {
        body: `Hi, do you handle ${service}? Roughly what would that run?`,
        daysAgo,
        seq: 0,
      });
      counts.messages += 1;
      await seedApprovedSmsReply(ctx, persona, customer.customerId, {
        body: `Happy to help with ${service} — we can take a look this week. What's your address?`,
        daysAgo,
      });
      counts.actions += 1;
      counts.approvedActions += 1;
      if (PAYMENT_BUCKETS.has(daysAgo)) {
        await seedPayment(ctx, {
          customerId: customer.customerId,
          amountCents: 12_000 + i * 1_500,
          daysAgo,
          seq: 0,
        });
        counts.payments += 1;
      }
    } else {
      // EMAIL spine: email inbound + a PENDING email reply (keeps the review
      // queue populated with historical work, not shipped).
      const customerId = await seedInboundEmail(ctx, persona, {
        subject: `Question about ${service}`,
        body: `Following up on your ${service} availability — are you open next week?`,
        daysAgo,
        seq: 0,
      });
      counts.customers += 1;
      counts.customersCreated += 1;
      counts.messages += 1;
      await seedAction(ctx, {
        customerId,
        actionType: 'send_email_reply',
        disposition: 'pending',
        daysAgo,
        payload: {
          to: persona.email,
          subject: `Re: Question about ${service}`,
          body: `Thanks for reaching out about ${service} — we have a couple of openings next week.`,
        },
      });
      counts.actions += 1;
      if (PAYMENT_BUCKETS.has(daysAgo)) {
        await seedPayment(ctx, {
          customerId,
          amountCents: 9_500 + i * 1_500,
          daysAgo,
          seq: 0,
        });
        counts.payments += 1;
      }
    }
  }

  return { tenantId: ctx.target.tenantId, generatorId: GENERATOR_ID, counts };
}

const generator: SeedGenerator = {
  id: GENERATOR_ID,
  describe:
    'Temporal-variety flagship: customers/messages/actions/payments spread across ' +
    'daysAgo {0,1,3,7,30,90,180} so window projections show old and new.',
  seed,
};

registerSeedGenerator(generator);

export default generator;
