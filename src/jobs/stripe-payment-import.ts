// Stripe payment import. Pulls charges from the operator's Stripe
// Connect account, upserts each into external_payments (versioned),
// and links to the reeve customer when the Stripe customer has
// already been imported. Payments referencing an unimported Stripe
// customer land with customer_id=NULL and external_customer_id set;
// the next stripe-customer-import pass back-fills via
// backfillPaymentCustomerLinks (which the customer-import handler
// already calls).

import type {
  StripeImporter,
  StripePayment,
} from '../adapters/imports/stripe-imports-interface.js';
import type { CustomerId, TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { type ExternalPaymentId, upsertExternalPayment } from '../persistence/external-payments.js';
import { findImportedRecord, recordImport } from '../persistence/imported-records.js';

export interface ImportStripePaymentsArgs {
  readonly tenantId: TenantId;
  readonly importer: StripeImporter;
  readonly pageSize?: number;
  readonly pageLimit?: number;
}

export interface ImportStripePaymentsResult {
  readonly fetched: number;
  readonly inserted: number;
  readonly versioned: number;
  readonly unchanged: number;
  readonly customerLinksFound: number;
  readonly customerLinksMissing: number;
  readonly errors: ReadonlyArray<{ externalId: string; error: string }>;
}

const DEFAULT_PAGE_LIMIT = 50;

export async function importStripePayments(
  args: ImportStripePaymentsArgs,
): Promise<ImportStripePaymentsResult> {
  const pageLimit = args.pageLimit ?? DEFAULT_PAGE_LIMIT;
  let cursor: string | null = null;
  let fetched = 0;
  let inserted = 0;
  let versioned = 0;
  let unchanged = 0;
  let customerLinksFound = 0;
  let customerLinksMissing = 0;
  const errors: Array<{ externalId: string; error: string }> = [];

  for (let page = 0; page < pageLimit; page += 1) {
    const fetchArgs: Parameters<StripeImporter['fetchPayments']>[0] = {
      tenantId: args.tenantId,
      ...(args.pageSize !== undefined ? { pageSize: args.pageSize } : {}),
      cursor,
    };
    const result = await args.importer.fetchPayments(fetchArgs);
    fetched += result.payments.length;

    for (const payment of result.payments) {
      try {
        const outcome = await ingestOne(args.tenantId, payment);
        if (outcome.action === 'inserted') inserted += 1;
        else if (outcome.action === 'versioned') versioned += 1;
        else unchanged += 1;
        if (outcome.customerLinked) customerLinksFound += 1;
        else if (payment.externalCustomerId) customerLinksMissing += 1;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logger.warn(
          { tenantId: args.tenantId, externalId: payment.externalId, err: reason },
          'stripe payment import: per-payment failure',
        );
        errors.push({ externalId: payment.externalId, error: reason });
      }
    }

    if (!result.hasMore || !result.nextCursor) break;
    cursor = result.nextCursor;
  }

  return {
    fetched,
    inserted,
    versioned,
    unchanged,
    customerLinksFound,
    customerLinksMissing,
    errors,
  };
}

interface IngestOutcome {
  readonly action: 'inserted' | 'versioned' | 'unchanged';
  readonly customerLinked: boolean;
  readonly paymentId: ExternalPaymentId;
}

async function ingestOne(tenantId: TenantId, payment: StripePayment): Promise<IngestOutcome> {
  const customerId = payment.externalCustomerId
    ? await findReeveCustomerForStripeId(tenantId, payment.externalCustomerId)
    : null;

  const result = await upsertExternalPayment(tenantId, {
    externalVendor: 'stripe',
    externalId: payment.externalId,
    customerId,
    externalCustomerId: payment.externalCustomerId,
    amountCents: payment.amountCents,
    currency: payment.currency,
    status: payment.status,
    description: payment.description,
    occurredAt: payment.occurredAt,
    refundedAmountCents: payment.refundedAmountCents,
    raw: payment.raw,
  });

  // Record the (stripe, payment, ch_xxx) → payment.id mapping in the
  // generic ledger so the Sprint 7d pricing-model agent (or any
  // future reader) can navigate from the external charge id to the
  // reeve row without joining over external_payments.
  await recordImport(tenantId, {
    source: 'stripe',
    externalType: 'invoice',
    externalId: payment.externalId,
    // Closest reeve concept; the pricing-model agent reads
    // external_payments directly. Using 'booking' here mirrors how QBO
    // invoices are recorded — the internal_type is audit metadata.
    internalType: 'booking',
    internalId: result.payment.id,
    raw: payment.raw,
  });

  return {
    action: result.action,
    customerLinked: customerId !== null,
    paymentId: result.payment.id,
  };
}

async function findReeveCustomerForStripeId(
  tenantId: TenantId,
  externalCustomerId: string,
): Promise<CustomerId | null> {
  const mapping = await findImportedRecord(tenantId, 'stripe', 'customer', externalCustomerId);
  if (!mapping) return null;
  return mapping.internalId as CustomerId;
}
