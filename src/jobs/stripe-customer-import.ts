// Stripe customer import. Pulls customers from the operator's Stripe
// Connect account and maps each to a reeve customer via email-based
// dedup, recording the (stripe, customer, cus_xxx) → customer.id
// mapping in imported_external_records.
//
// After each customer mapping, back-fills any Stripe payments that
// arrived before the customer was imported (mirrors the QBO invoice
// back-fill flow from 7b).

import type {
  StripeCustomer,
  StripeImporter,
} from '../adapters/imports/stripe-imports-interface.js';
import type { Customer, CustomerId, TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { findOrCreateCustomerByEmail } from '../persistence/customer-emails.js';
import { createCustomer } from '../persistence/customers.js';
import { backfillPaymentCustomerLinks } from '../persistence/external-payments.js';
import { findImportedRecord, recordImport } from '../persistence/imported-records.js';

export interface ImportStripeCustomersArgs {
  readonly tenantId: TenantId;
  readonly importer: StripeImporter;
  readonly pageSize?: number;
  readonly pageLimit?: number;
}

export interface ImportStripeCustomersResult {
  readonly fetched: number;
  readonly created: number;
  readonly linked: number;
  readonly skippedAlreadyImported: number;
  readonly paymentsBackfilled: number;
  readonly errors: ReadonlyArray<{ externalId: string; error: string }>;
}

const DEFAULT_PAGE_LIMIT = 50;

export async function importStripeCustomers(
  args: ImportStripeCustomersArgs,
): Promise<ImportStripeCustomersResult> {
  const pageLimit = args.pageLimit ?? DEFAULT_PAGE_LIMIT;
  let cursor: string | null = null;
  let fetched = 0;
  let created = 0;
  let linked = 0;
  let skippedAlreadyImported = 0;
  let paymentsBackfilled = 0;
  const errors: Array<{ externalId: string; error: string }> = [];

  for (let page = 0; page < pageLimit; page += 1) {
    const fetchArgs: Parameters<StripeImporter['fetchCustomers']>[0] = {
      tenantId: args.tenantId,
      ...(args.pageSize !== undefined ? { pageSize: args.pageSize } : {}),
      cursor,
    };
    const result = await args.importer.fetchCustomers(fetchArgs);
    fetched += result.customers.length;

    for (const stripe of result.customers) {
      try {
        const outcome = await ingestOne(args.tenantId, stripe);
        if (outcome.kind === 'skipped_already_imported') skippedAlreadyImported += 1;
        else if (outcome.kind === 'created') created += 1;
        else if (outcome.kind === 'linked') linked += 1;
        paymentsBackfilled += outcome.paymentsBackfilled;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logger.warn(
          { tenantId: args.tenantId, externalId: stripe.externalId, err: reason },
          'stripe customer import: per-customer failure',
        );
        errors.push({ externalId: stripe.externalId, error: reason });
      }
    }

    if (!result.hasMore || !result.nextCursor) break;
    cursor = result.nextCursor;
  }

  return {
    fetched,
    created,
    linked,
    skippedAlreadyImported,
    paymentsBackfilled,
    errors,
  };
}

interface IngestOutcome {
  readonly kind: 'created' | 'linked' | 'skipped_already_imported';
  readonly paymentsBackfilled: number;
}

async function ingestOne(tenantId: TenantId, stripe: StripeCustomer): Promise<IngestOutcome> {
  const existingImport = await findImportedRecord(
    tenantId,
    'stripe',
    'customer',
    stripe.externalId,
  );
  if (existingImport) {
    return { kind: 'skipped_already_imported', paymentsBackfilled: 0 };
  }

  let customer: Customer;
  let createdNew = false;
  if (stripe.email) {
    const result = await findOrCreateCustomerByEmail(
      tenantId,
      stripe.email,
      preferredDisplayName(stripe),
    );
    customer = result.customer;
    createdNew = result.created;
  } else {
    customer = await createCustomer(tenantId, {
      displayName: preferredDisplayName(stripe),
      notes: stripe.description,
    });
    createdNew = true;
  }

  await recordImport(tenantId, {
    source: 'stripe',
    externalType: 'customer',
    externalId: stripe.externalId,
    internalType: 'customer',
    internalId: customer.id,
    raw: stripe.raw,
  });

  // Back-fill any payments that referenced this Stripe customer id
  // before we knew which reeve customer it mapped to.
  const paymentsBackfilled = await backfillPaymentCustomerLinks(
    tenantId,
    'stripe',
    stripe.externalId,
    customer.id,
  );
  if (paymentsBackfilled > 0) {
    logger.debug(
      { tenantId, externalId: stripe.externalId, paymentsBackfilled },
      'stripe customer import: linked dangling payments',
    );
  }

  return {
    kind: createdNew ? 'created' : 'linked',
    paymentsBackfilled,
  };
}

function preferredDisplayName(stripe: StripeCustomer): string | null {
  if (stripe.name?.trim()) return stripe.name.trim();
  if (stripe.description?.trim()) return stripe.description.trim();
  return null;
}

// Re-exports for callers that want to look up by id without pulling
// in a second module.
export type { CustomerId };
