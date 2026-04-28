// QBO invoice import. Pulls invoices (with line items) from
// QuickBooks Online via the adapter, upserts each into
// external_invoices + external_invoice_lines, and links to the
// reeve customer when the QBO customer has already been imported.
//
// Invoice records that reference a QBO customer we haven't imported
// yet land with customer_id NULL and external_customer_id set; a
// later customer-import pass back-fills them via
// backfillInvoiceCustomerLinks. The pricing-model agent (7d) will
// only consult invoices with a non-null customer_id.

import type { QBOImporter, QBOInvoice } from '../adapters/imports/qbo-interface.js';
import type { CustomerId, TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { type ExternalInvoiceId, upsertExternalInvoice } from '../persistence/external-invoices.js';
import { findImportedRecord, recordImport } from '../persistence/imported-records.js';

export interface ImportQBOInvoicesArgs {
  readonly tenantId: TenantId;
  readonly importer: QBOImporter;
  readonly pageSize?: number;
  readonly pageLimit?: number;
}

export interface ImportQBOInvoicesResult {
  readonly fetched: number;
  readonly inserted: number;
  readonly updated: number;
  readonly linesWritten: number;
  readonly customerLinksFound: number;
  readonly customerLinksMissing: number;
  readonly errors: ReadonlyArray<{ externalId: string; error: string }>;
}

const DEFAULT_PAGE_LIMIT = 50;

export async function importQBOInvoices(
  args: ImportQBOInvoicesArgs,
): Promise<ImportQBOInvoicesResult> {
  const pageLimit = args.pageLimit ?? DEFAULT_PAGE_LIMIT;
  let cursor: string | null = null;
  let fetched = 0;
  let inserted = 0;
  let updated = 0;
  let linesWritten = 0;
  let customerLinksFound = 0;
  let customerLinksMissing = 0;
  const errors: Array<{ externalId: string; error: string }> = [];

  for (let page = 0; page < pageLimit; page += 1) {
    const fetchArgs: Parameters<QBOImporter['fetchInvoices']>[0] = {
      tenantId: args.tenantId,
      ...(args.pageSize !== undefined ? { pageSize: args.pageSize } : {}),
      cursor,
    };
    const result = await args.importer.fetchInvoices(fetchArgs);
    fetched += result.invoices.length;

    for (const invoice of result.invoices) {
      try {
        const outcome = await ingestOne(args.tenantId, invoice);
        if (outcome.action === 'inserted') inserted += 1;
        else updated += 1;
        linesWritten += outcome.lineCount;
        if (outcome.customerLinked) customerLinksFound += 1;
        else if (invoice.externalCustomerId) customerLinksMissing += 1;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        logger.warn(
          { tenantId: args.tenantId, externalId: invoice.externalId, err: reason },
          'qbo invoice import: per-invoice failure',
        );
        errors.push({ externalId: invoice.externalId, error: reason });
      }
    }

    if (!result.hasMore || !result.nextCursor) break;
    cursor = result.nextCursor;
  }

  return {
    fetched,
    inserted,
    updated,
    linesWritten,
    customerLinksFound,
    customerLinksMissing,
    errors,
  };
}

interface IngestOutcome {
  readonly action: 'inserted' | 'updated';
  readonly lineCount: number;
  readonly customerLinked: boolean;
  readonly invoiceId: ExternalInvoiceId;
}

async function ingestOne(tenantId: TenantId, invoice: QBOInvoice): Promise<IngestOutcome> {
  const customerId = invoice.externalCustomerId
    ? await findReeveCustomerForQBOId(tenantId, invoice.externalCustomerId)
    : null;

  const result = await upsertExternalInvoice(tenantId, {
    externalVendor: 'qbo',
    externalId: invoice.externalId,
    docNumber: invoice.docNumber,
    customerId,
    externalCustomerId: invoice.externalCustomerId,
    txnDate: invoice.txnDate,
    dueDate: invoice.dueDate,
    totalCents: invoice.totalCents,
    balanceCents: invoice.balanceCents,
    status: invoice.status,
    vendorUpdatedAt: invoice.metaUpdatedAt,
    raw: invoice.raw,
    lines: invoice.lines.map((line) => ({
      lineNumber: line.lineNumber,
      externalItemId: line.externalItemId,
      externalItemName: line.externalItemName,
      description: line.description,
      quantity: line.quantity,
      unitPriceCents: line.unitPriceCents,
      amountCents: line.amountCents,
      serviceDate: line.serviceDate,
    })),
  });

  // Record the (qbo, invoice, externalId) → invoice mapping so the
  // generic ledger reflects this import. ON CONFLICT DO NOTHING means
  // re-runs leave the original mapping intact (matches the contract
  // we set up in 7a).
  await recordImport(tenantId, {
    source: 'qbo',
    externalType: 'invoice',
    externalId: invoice.externalId,
    internalType: 'booking', // closest reeve concept; pricing-model uses external_invoices directly
    internalId: result.invoice.id,
    raw: invoice.raw,
  });

  return {
    action: result.action,
    lineCount: result.lineCount,
    customerLinked: customerId !== null,
    invoiceId: result.invoice.id,
  };
}

async function findReeveCustomerForQBOId(
  tenantId: TenantId,
  externalCustomerId: string,
): Promise<CustomerId | null> {
  const mapping = await findImportedRecord(tenantId, 'qbo', 'customer', externalCustomerId);
  if (!mapping) return null;
  return mapping.internalId as CustomerId;
}
