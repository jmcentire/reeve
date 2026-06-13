// Pricing-bootstrap as a pg-boss job. The onboarder agent's step 3
// promised the operator we'd "read your site for pricing"; for v0.5
// that was a fire-and-forget call from the HTTP handler. v0.6
// promotes it to a proper queued job:
//
//   - Persistent enqueue: server restart mid-scrape doesn't lose work.
//   - Retry on transient failure: pg-boss handles backoff.
//   - Visible job state: ops can see what's pending / failed / retried.
//
// The onboarder calls enqueuePricingBootstrap (lightweight: writes a
// row); the scheduler process picks the job up via boss.work and runs
// runPricingBootstrap end-to-end. Failures throw — pg-boss retries
// up to its configured retry limit, then the job moves to a dead-letter
// state visible via the boss API.

import type PgBoss from 'pg-boss';
import { scrapeWebsite } from '../adapters/web-scrape/index.js';
import { type PricingBootstrapInput, runPricingBootstrap } from '../agents/pricing-bootstrap.js';
import type { AgentTransport } from '../agents/runtime.js';
import type { TenantId } from '../domain/types.js';
import type { Scraper } from '../domain/web-scrape.js';
import { logger } from '../observability/logger.js';
import { getTenantById } from '../persistence/tenants.js';

export const PRICING_BOOTSTRAP_QUEUE = 'reeve.pricing-bootstrap-from-onboarding';

export interface PricingBootstrapJobData {
  readonly tenantId: TenantId;
  readonly websiteUrl: string;
  readonly correlationId: string | null;
}

// Enqueue helper. The onboarder's DispatchContext receives a function
// of this shape — production wires it through pg-boss, tests pass a
// stub that records the call.
export type PricingBootstrapEnqueue = (data: PricingBootstrapJobData) => Promise<void>;

export function makeBossEnqueue(boss: PgBoss): PricingBootstrapEnqueue {
  return async (data) => {
    await boss.send(PRICING_BOOTSTRAP_QUEUE, data, {
      retryLimit: 3,
      retryDelay: 60, // seconds — Telnyx/website returning a transient 5xx is the common case
      retryBackoff: true,
    });
  };
}

// Worker handler. The scheduler boots this; pg-boss invokes it for each
// job dequeued from PRICING_BOOTSTRAP_QUEUE. Looks up the tenant name,
// constructs the runPricingBootstrap input, runs it. The persistence
// helper inside runPricingBootstrap stamps a propose_pricing_model
// action; the operator sees it in their review queue post-graduation.
export async function runPricingBootstrapJob(args: {
  transport: AgentTransport;
  data: PricingBootstrapJobData;
  // The jobs layer owns the concrete scraper wiring (agents/ can't import
  // the adapter). Defaults to the real fetch-based scrapeWebsite; tests
  // inject a stub so the worker path doesn't go to the network.
  scraper?: Scraper;
}): Promise<void> {
  const { transport, data } = args;
  const scraper = args.scraper ?? scrapeWebsite;
  const tenant = await getTenantById(data.tenantId);
  if (!tenant) {
    // Tenant deleted between enqueue and dequeue. Don't retry — there's
    // no work for a non-existent tenant. Throw a non-retryable form.
    logger.warn(
      { tenantId: data.tenantId },
      'pricing-bootstrap job: tenant no longer exists; dropping',
    );
    return;
  }
  const input: PricingBootstrapInput = {
    tenantId: data.tenantId,
    operatorBusinessName: tenant.name,
    websiteUrl: data.websiteUrl,
    invoiceSamples: [],
    correlationId: data.correlationId,
  };
  await runPricingBootstrap({ transport, input, scraper });
}
