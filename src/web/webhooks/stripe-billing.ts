// Direct Stripe Billing webhook endpoint for Reeve's platform subscription.
//
// Stripe POSTs raw JSON here. Reeve verifies the Stripe signature before
// parsing or applying anything, then delegates the verified event to the
// jobs-layer processor. There is no relay or polling hop in this path.
//
// Returns:
//   - 200 for applied, duplicate, ignored, or unmapped verified events
//   - 400 for malformed verified payloads
//   - 401 for invalid signatures
//   - 503 when billing webhook verification/processing is not configured or
//     a transient persistence failure should be retried by Stripe

import { Hono } from 'hono';
import type { PlatformBilling } from '../../adapters/payments/stripe-billing-interface.js';
import { processStripeBillingWebhookEvent } from '../../jobs/process-stripe-billing-webhook.js';
import { logger } from '../../observability/logger.js';

export interface StripeBillingWebhookRoutesArgs {
  readonly billing?: PlatformBilling | undefined;
}

export function stripeBillingWebhookRoutes(args: StripeBillingWebhookRoutesArgs): Hono {
  const app = new Hono();

  app.post('/webhooks/stripe-billing', async (c) => {
    if (!args.billing) {
      logger.error('stripe-billing webhook: adapter not configured');
      return c.json({ error: 'billing webhook not configured' }, 503);
    }

    let payload: string;
    try {
      payload = await c.req.text();
    } catch (err) {
      logger.warn({ err: errorMessage(err) }, 'stripe-billing webhook: failed to read body');
      return c.json({ error: 'bad request' }, 400);
    }

    const signatureHeader = c.req.header('stripe-signature') ?? '';
    const verification = args.billing.constructEvent({ payload, signatureHeader });
    if (verification.kind === 'invalid_signature') {
      if (verification.reason.includes('not configured')) {
        logger.error(
          { reason: verification.reason },
          'stripe-billing webhook: signing secret not configured',
        );
        return c.json({ error: 'billing webhook not configured' }, 503);
      }
      logger.warn({ reason: verification.reason }, 'stripe-billing webhook: invalid signature');
      return c.json({ error: 'invalid signature' }, 401);
    }
    if (verification.kind === 'malformed') {
      logger.warn({ reason: verification.reason }, 'stripe-billing webhook: malformed payload');
      return c.json({ error: 'malformed payload' }, 400);
    }

    try {
      const result = await processStripeBillingWebhookEvent(verification.event);
      return c.json({ ok: true, ...result }, 200);
    } catch (err) {
      logger.error(
        { eventId: verification.event.id, err: errorMessage(err) },
        'stripe-billing webhook: processing failed; Stripe should retry',
      );
      return c.json({ error: 'processing failed' }, 503);
    }
  });

  return app;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
