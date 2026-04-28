// QBO customer import. Pulls customers from QuickBooks Online via the
// adapter, maps each to a reeve customer (find-or-create by email),
// and records the mapping in imported_external_records so re-running
// the import is a no-op.
//
// Customers without an email get a fresh reeve customer per QBO id.
// Two QBO customers sharing an email collapse to one reeve customer
// (the first-seen wins; the second's QBO id maps to the same internal
// id). Notes are preserved on first ingest; we don't overwrite an
// existing customer's notes if a re-import sees a different value
// (operator may have edited them in chat already).

import type { QBOCustomer, QBOImporter } from '../adapters/imports/qbo-interface.js';
import type { Customer, CustomerId, TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import {
  attachEmailToCustomer,
  findCustomerByEmail,
  findOrCreateCustomerByEmail,
} from '../persistence/customer-emails.js';
import { createCustomer } from '../persistence/customers.js';
import { backfillInvoiceCustomerLinks } from '../persistence/external-invoices.js';
import { findImportedRecord, recordImport } from '../persistence/imported-records.js';

export interface ImportQBOCustomersArgs {
  readonly tenantId: TenantId;
  readonly importer: QBOImporter;
  // Soft cap on how many to fetch per page. Total pulled per call is
  // page-size × pages-walked; the importer iterates pages until the
  // adapter signals hasMore=false or until pageLimit is reached.
  readonly pageSize?: number;
  readonly pageLimit?: number; // default 50 → 200 × 50 = 10k upper bound
}

export interface ImportQBOCustomersResult {
  readonly fetched: number;
  readonly created: number;
  readonly linked: number; // existing reeve customer + new QBO mapping
  readonly skippedAlreadyImported: number;
  readonly errors: ReadonlyArray<{ externalId: string; error: string }>;
}

const DEFAULT_PAGE_LIMIT = 50;

export async function importQBOCustomers(
  args: ImportQBOCustomersArgs,
): Promise<ImportQBOCustomersResult> {
  const pageLimit = args.pageLimit ?? DEFAULT_PAGE_LIMIT;
  let cursor: string | null = null;
  let fetched = 0;
  let created = 0;
  let linked = 0;
  let skippedAlreadyImported = 0;
  const errors: Array<{ externalId: string; error: string }> = [];

  for (let page = 0; page < pageLimit; page += 1) {
    const fetchArgs: Parameters<QBOImporter['fetchCustomers']>[0] = {
      tenantId: args.tenantId,
      ...(args.pageSize !== undefined ? { pageSize: args.pageSize } : {}),
      cursor,
    };
    const result = await args.importer.fetchCustomers(fetchArgs);
    fetched += result.customers.length;

    for (const qbo of result.customers) {
      try {
        const outcome = await ingestOne(args.tenantId, qbo);
        if (outcome === 'skipped_already_imported') skippedAlreadyImported += 1;
        else if (outcome === 'created') created += 1;
        else if (outcome === 'linked') linked += 1;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logger.warn(
          { tenantId: args.tenantId, externalId: qbo.externalId, err: reason },
          'qbo customer import: per-customer failure',
        );
        errors.push({ externalId: qbo.externalId, error: reason });
      }
    }

    if (!result.hasMore || !result.nextCursor) break;
    cursor = result.nextCursor;
  }

  return { fetched, created, linked, skippedAlreadyImported, errors };
}

type IngestOutcome = 'created' | 'linked' | 'skipped_already_imported';

async function ingestOne(tenantId: TenantId, qbo: QBOCustomer): Promise<IngestOutcome> {
  // Idempotency: if we've already imported this QBO id, skip.
  const existingImport = await findImportedRecord(tenantId, 'qbo', 'customer', qbo.externalId);
  if (existingImport) return 'skipped_already_imported';

  // Email-based dedup. With an email we look it up; same email → same
  // reeve customer. Without an email, we always create a fresh row.
  let customer: Customer;
  let createdNew = false;
  if (qbo.emailAddress) {
    const result = await findOrCreateCustomerByEmail(
      tenantId,
      qbo.emailAddress,
      preferredDisplayName(qbo),
    );
    customer = result.customer;
    createdNew = result.created;
  } else {
    customer = await createCustomer(tenantId, {
      displayName: preferredDisplayName(qbo),
      notes: qbo.notes,
    });
    createdNew = true;
  }

  await recordImport(tenantId, {
    source: 'qbo',
    externalType: 'customer',
    externalId: qbo.externalId,
    internalType: 'customer',
    internalId: customer.id,
    raw: qbo.raw,
  });

  // Back-fill any invoices that arrived before this customer was
  // imported. The first customer-import pass after an invoice-import
  // pass cleans up the dangling references in one go.
  const backfilled = await backfillInvoiceCustomerLinks(
    tenantId,
    'qbo',
    qbo.externalId,
    customer.id,
  );
  if (backfilled > 0) {
    logger.debug(
      { tenantId, externalId: qbo.externalId, backfilled },
      'qbo customer import: linked dangling invoices',
    );
  }

  return createdNew ? 'created' : 'linked';
}

function preferredDisplayName(qbo: QBOCustomer): string | null {
  if (qbo.displayName?.trim()) return qbo.displayName.trim();
  if (qbo.companyName?.trim()) return qbo.companyName.trim();
  return null;
}

// Re-export so callers can attach additional emails if QBO provides
// secondary addresses in a future revision (not in v0).
export { attachEmailToCustomer, findCustomerByEmail };
export type { CustomerId };
