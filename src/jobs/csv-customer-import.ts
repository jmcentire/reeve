// CSV customer import. Mirrors the QBO and Stripe customer-import jobs:
// take pre-parsed customer rows from the CSV adapter, dedup by email,
// record provenance in imported_external_records, return per-row counts.
//
// CSVs come from the operator's spreadsheet — Squarespace export, an
// Excel file they email themselves, a Google Sheets download. Re-running
// with the same `importLabel` is a no-op (idempotency via the imported-
// records ledger); re-running with a different label re-imports as
// "different source," which is the right semantic for "I uploaded
// my-customers-2024.csv and now I'm uploading my-customers-2025.csv."

import {
  type CsvCustomerMapping,
  applyCustomerMapping,
  parseCsv,
} from '../adapters/imports/csv.js';
import type { Customer, TenantId } from '../domain/types.js';
import { logger } from '../observability/logger.js';
import { findOrCreateCustomerByEmail } from '../persistence/customer-emails.js';
import { findImportedRecord, recordImport } from '../persistence/imported-records.js';

export interface ImportCsvCustomersArgs {
  readonly tenantId: TenantId;
  readonly csvContent: string;
  readonly mapping: CsvCustomerMapping;
  // Namespacing for synthetic external_ids when the CSV has no
  // operator-supplied id column. Same label on re-run = idempotent;
  // new label = fresh ingest of every row. Required (no default) —
  // a default like 'csv:default' is a footgun: a second upload with
  // the same label-by-default collides line-for-line with the first
  // and silently dedups rows that are actually new customers. Make
  // the operator name the upload.
  readonly importLabel: string;
}

export interface ImportCsvCustomersResult {
  readonly fetched: number;
  readonly created: number;
  readonly linked: number;
  readonly skippedAlreadyImported: number;
  readonly errors: ReadonlyArray<{ lineNumber: number; error: string }>;
}

export async function importCsvCustomers(
  args: ImportCsvCustomersArgs,
): Promise<ImportCsvCustomersResult> {
  const importLabel = args.importLabel.trim();
  if (importLabel.length === 0) {
    throw new Error('importCsvCustomers: importLabel is required and must be non-empty');
  }
  const parsed = parseCsv(args.csvContent);
  const { customers, errors: mappingErrors } = applyCustomerMapping(
    parsed,
    args.mapping,
    importLabel,
  );

  let created = 0;
  let linked = 0;
  let skippedAlreadyImported = 0;
  const errors: { lineNumber: number; error: string }[] = mappingErrors.map((e) => ({
    lineNumber: e.lineNumber,
    error: e.reason,
  }));

  for (const customer of customers) {
    try {
      const outcome = await ingestOne(args.tenantId, customer);
      if (outcome === 'skipped_already_imported') skippedAlreadyImported += 1;
      else if (outcome === 'created') created += 1;
      else if (outcome === 'linked') linked += 1;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn(
        { tenantId: args.tenantId, lineNumber: customer.lineNumber, err: reason },
        'csv customer import: per-row failure',
      );
      errors.push({ lineNumber: customer.lineNumber, error: reason });
    }
  }

  return {
    fetched: customers.length,
    created,
    linked,
    skippedAlreadyImported,
    errors,
  };
}

type IngestOutcome = 'created' | 'linked' | 'skipped_already_imported';

interface ParsedCustomerForIngest {
  readonly externalId: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly notes: string | null;
  readonly lineNumber: number;
  readonly raw: Readonly<Record<string, string>>;
}

async function ingestOne(
  tenantId: TenantId,
  parsed: ParsedCustomerForIngest,
): Promise<IngestOutcome> {
  // Idempotency: same (tenant, source='csv', externalType='customer',
  // externalId) means we've already imported this row.
  const existingImport = await findImportedRecord(tenantId, 'csv', 'customer', parsed.externalId);
  if (existingImport) return 'skipped_already_imported';

  // Email-based dedup against the canonical reeve customer. Two CSV
  // rows with the same email collapse to one reeve customer; the
  // first-seen wins for displayName/notes per the project convention
  // (don't overwrite operator-curated fields on re-import). The hints
  // we pass are only applied at *create* time; for an existing
  // customer they're discarded.
  const result = await findOrCreateCustomerByEmail(
    tenantId,
    parsed.email,
    parsed.displayName,
    parsed.notes,
  );
  const customer: Customer = result.customer;
  const createdNew = result.created;

  await recordImport(tenantId, {
    source: 'csv',
    externalType: 'customer',
    externalId: parsed.externalId,
    internalType: 'customer',
    internalId: customer.id,
    raw: { ...parsed.raw, _line: String(parsed.lineNumber) },
  });

  return createdNew ? 'created' : 'linked';
}
