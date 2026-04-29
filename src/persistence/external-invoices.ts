// External invoice persistence. Faithful copy of imported vendor
// invoices + line items. Tenant-scoped via RLS.
//
// Upsert on (tenant_id, external_vendor, external_id) so re-imports
// update the snapshot in place. Lines are replaced wholesale on each
// upsert (DELETE + INSERT) — QBO can mutate line numbers and amounts
// freely between imports, and the simplest way to keep the row set
// consistent is to rewrite it.

import type { CustomerId, TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

declare const invoiceBrand: unique symbol;
export type ExternalInvoiceId = string & { readonly [invoiceBrand]: 'ExternalInvoiceId' };
export const externalInvoiceId = (s: string): ExternalInvoiceId => s as ExternalInvoiceId;

export type InvoiceStatus = 'paid' | 'partial' | 'unpaid' | 'void' | 'unknown';

export interface ExternalInvoice {
  readonly id: ExternalInvoiceId;
  readonly tenantId: TenantId;
  readonly externalVendor: string;
  readonly externalId: string;
  readonly docNumber: string | null;
  readonly customerId: CustomerId | null;
  readonly externalCustomerId: string | null;
  readonly txnDate: string | null;
  readonly dueDate: string | null;
  readonly totalCents: number;
  readonly balanceCents: number;
  readonly status: InvoiceStatus;
  readonly vendorUpdatedAt: Date | null;
}

export interface ExternalInvoiceLine {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly invoiceId: ExternalInvoiceId;
  readonly lineNumber: number;
  readonly externalItemId: string | null;
  readonly externalItemName: string | null;
  readonly description: string | null;
  readonly quantity: number | null;
  readonly unitPriceCents: number | null;
  readonly amountCents: number;
  readonly serviceDate: string | null;
}

interface InvoiceRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly external_vendor: string;
  readonly external_id: string;
  readonly doc_number: string | null;
  readonly customer_id: string | null;
  readonly external_customer_id: string | null;
  readonly txn_date: string | null;
  readonly due_date: string | null;
  readonly total_cents: string;
  readonly balance_cents: string;
  readonly status: InvoiceStatus;
  readonly vendor_updated_at: Date | null;
}

interface LineRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly invoice_id: string;
  readonly line_number: number;
  readonly external_item_id: string | null;
  readonly external_item_name: string | null;
  readonly description: string | null;
  readonly quantity: string | null;
  readonly unit_price_cents: string | null;
  readonly amount_cents: string;
  readonly service_date: string | null;
}

function rowToInvoice(row: InvoiceRow): ExternalInvoice {
  return {
    id: externalInvoiceId(row.id),
    tenantId: row.tenant_id as TenantId,
    externalVendor: row.external_vendor,
    externalId: row.external_id,
    docNumber: row.doc_number,
    customerId: row.customer_id ? (row.customer_id as CustomerId) : null,
    externalCustomerId: row.external_customer_id,
    txnDate: row.txn_date,
    dueDate: row.due_date,
    totalCents: Number.parseInt(row.total_cents, 10),
    balanceCents: Number.parseInt(row.balance_cents, 10),
    status: row.status,
    vendorUpdatedAt: row.vendor_updated_at,
  };
}

function rowToLine(row: LineRow): ExternalInvoiceLine {
  return {
    id: row.id,
    tenantId: row.tenant_id as TenantId,
    invoiceId: externalInvoiceId(row.invoice_id),
    lineNumber: row.line_number,
    externalItemId: row.external_item_id,
    externalItemName: row.external_item_name,
    description: row.description,
    quantity: row.quantity ? Number.parseFloat(row.quantity) : null,
    unitPriceCents: row.unit_price_cents ? Number.parseInt(row.unit_price_cents, 10) : null,
    amountCents: Number.parseInt(row.amount_cents, 10),
    serviceDate: row.service_date,
  };
}

export interface UpsertInvoiceArgs {
  readonly externalVendor: string;
  readonly externalId: string;
  readonly docNumber: string | null;
  readonly customerId: CustomerId | null;
  readonly externalCustomerId: string | null;
  readonly txnDate: string | null;
  readonly dueDate: string | null;
  readonly totalCents: number;
  readonly balanceCents: number;
  readonly status: InvoiceStatus;
  readonly vendorUpdatedAt: Date | null;
  readonly raw: Readonly<Record<string, unknown>>;
  readonly lines: readonly UpsertInvoiceLineArgs[];
}

export interface UpsertInvoiceLineArgs {
  readonly lineNumber: number;
  readonly externalItemId: string | null;
  readonly externalItemName: string | null;
  readonly description: string | null;
  readonly quantity: number | null;
  readonly unitPriceCents: number | null;
  readonly amountCents: number;
  readonly serviceDate: string | null;
}

export interface UpsertInvoiceResult {
  readonly invoice: ExternalInvoice;
  readonly action: 'inserted' | 'updated';
  readonly lineCount: number;
}

// Upsert the invoice header and version its lines additively.
//
// The header is a normal upsert (operator-edited fields like doc_number
// can change in place — the header row's history is captured by re-
// importing into raw + vendor_updated_at).
//
// Lines are versioned: any currently-valid line that doesn't match the
// incoming line by (line_number) is closed (valid_until=now()), and
// every incoming line that materially differs from the currently-valid
// one for that line_number is recorded as a new version. Lines that
// match in every relevant field (item, quantity, price, amount,
// description) are left alone — re-imports of unchanged invoices add
// no new versions.
//
// Wrapped in a transaction so a partial failure leaves the prior state
// intact.
export async function upsertExternalInvoice(
  tenantId: TenantId,
  args: UpsertInvoiceArgs,
): Promise<UpsertInvoiceResult> {
  return withTenant(tenantId, async (client) => {
    await client.query('BEGIN');
    try {
      const result = await client.query<InvoiceRow & { xmax: string }>(
        `INSERT INTO external_invoices (
            tenant_id, external_vendor, external_id, doc_number,
            customer_id, external_customer_id,
            txn_date, due_date, total_cents, balance_cents,
            status, vendor_updated_at, raw
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
          ON CONFLICT (tenant_id, external_vendor, external_id)
            DO UPDATE SET
              doc_number = EXCLUDED.doc_number,
              customer_id = EXCLUDED.customer_id,
              external_customer_id = EXCLUDED.external_customer_id,
              txn_date = EXCLUDED.txn_date,
              due_date = EXCLUDED.due_date,
              total_cents = EXCLUDED.total_cents,
              balance_cents = EXCLUDED.balance_cents,
              status = EXCLUDED.status,
              vendor_updated_at = EXCLUDED.vendor_updated_at,
              raw = EXCLUDED.raw
          RETURNING id, tenant_id, external_vendor, external_id, doc_number,
                    customer_id, external_customer_id,
                    txn_date::text AS txn_date, due_date::text AS due_date,
                    total_cents::text AS total_cents, balance_cents::text AS balance_cents,
                    status, vendor_updated_at, xmax`,
        [
          tenantId,
          args.externalVendor,
          args.externalId,
          args.docNumber,
          args.customerId,
          args.externalCustomerId,
          args.txnDate,
          args.dueDate,
          args.totalCents,
          args.balanceCents,
          args.status,
          args.vendorUpdatedAt,
          args.raw,
        ],
      );
      const headerRow = result.rows[0];
      if (!headerRow) throw new Error('upsert external_invoices returned no row');
      const invoice = rowToInvoice(headerRow);
      const action: UpsertInvoiceResult['action'] = headerRow.xmax === '0' ? 'inserted' : 'updated';

      const lineCount = await reconcileLinesAdditively({
        client,
        tenantId,
        invoiceId: invoice.id,
        incoming: args.lines,
      });

      await client.query('COMMIT');
      return { invoice, action, lineCount };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
  });
}

export async function getExternalInvoiceByExternalId(
  tenantId: TenantId,
  externalVendor: string,
  externalId: string,
): Promise<ExternalInvoice | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<InvoiceRow>(
      `SELECT id, tenant_id, external_vendor, external_id, doc_number,
              customer_id, external_customer_id,
              txn_date::text AS txn_date, due_date::text AS due_date,
              total_cents::text AS total_cents, balance_cents::text AS balance_cents,
              status, vendor_updated_at
         FROM external_invoices
        WHERE external_vendor = $1 AND external_id = $2`,
      [externalVendor, externalId],
    );
    const row = result.rows[0];
    return row ? rowToInvoice(row) : null;
  });
}

export async function listInvoiceLines(
  tenantId: TenantId,
  invoiceId: ExternalInvoiceId,
  options: ListLinesOptions = {},
): Promise<readonly ExternalInvoiceLine[]> {
  const version = options.version ?? 'current';
  return withTenant(tenantId, async (client) => {
    const result = await client.query<LineRow>(
      `SELECT id, tenant_id, invoice_id, line_number,
              external_item_id, external_item_name, description,
              quantity::text AS quantity,
              unit_price_cents::text AS unit_price_cents,
              amount_cents::text AS amount_cents,
              service_date::text AS service_date
         FROM external_invoice_lines
        WHERE invoice_id = $1
          ${version === 'current' ? 'AND valid_until IS NULL' : ''}
        ORDER BY line_number ASC, valid_from ASC`,
      [invoiceId],
    );
    return result.rows.map(rowToLine);
  });
}

// Back-fill the customer_id on invoices that arrived before their
// QBO customer was imported. Used by the customer-import path so a
// later customer pull cleans up dangling invoice references.
export async function backfillInvoiceCustomerLinks(
  tenantId: TenantId,
  externalVendor: string,
  externalCustomerId: string,
  customerId: CustomerId,
): Promise<number> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ count: string }>(
      `WITH upd AS (
         UPDATE external_invoices
            SET customer_id = $3
          WHERE external_vendor = $1
            AND external_customer_id = $2
            AND customer_id IS NULL
          RETURNING id
       )
       SELECT count(*)::text AS count FROM upd`,
      [externalVendor, externalCustomerId, customerId],
    );
    return Number.parseInt(result.rows[0]?.count ?? '0', 10);
  });
}

// Type alias for a pg client so reconcileLinesAdditively doesn't need
// to import pg.PoolClient explicitly.
type PgClient = Parameters<Parameters<typeof withTenant>[1]>[0];

interface ReconcileLinesArgs {
  readonly client: PgClient;
  readonly tenantId: TenantId;
  readonly invoiceId: ExternalInvoiceId;
  readonly incoming: readonly UpsertInvoiceLineArgs[];
}

interface CurrentLineRow {
  readonly id: string;
  readonly line_number: number;
  readonly external_item_id: string | null;
  readonly external_item_name: string | null;
  readonly description: string | null;
  readonly quantity: string | null;
  readonly unit_price_cents: string | null;
  readonly amount_cents: string;
  readonly service_date: string | null;
}

// Additive reconciliation. For each line_number in the incoming set:
//   - If no current row exists → INSERT the new line.
//   - If a current row exists and matches every relevant field → leave
//     it alone (idempotent re-import does not churn versions).
//   - If a current row exists and differs → close the old row
//     (UPDATE … SET valid_until = now()) and INSERT the new version.
// For each currently-valid line whose line_number is NOT in the
// incoming set → close it (UPDATE … SET valid_until = now()). The
// invoice still tracks the dropped line in history; "current" lines
// reflect the latest vendor view.
//
// Returns the count of currently-valid lines after the reconcile.
async function reconcileLinesAdditively(args: ReconcileLinesArgs): Promise<number> {
  const { client, tenantId, invoiceId, incoming } = args;
  const currentResult = await client.query<CurrentLineRow>(
    `SELECT id, line_number,
            external_item_id, external_item_name, description,
            quantity::text AS quantity,
            unit_price_cents::text AS unit_price_cents,
            amount_cents::text AS amount_cents,
            service_date::text AS service_date
       FROM external_invoice_lines
      WHERE invoice_id = $1 AND valid_until IS NULL`,
    [invoiceId],
  );
  const currentByLine = new Map<number, CurrentLineRow>(
    currentResult.rows.map((r) => [r.line_number, r]),
  );
  const incomingByLine = new Map<number, UpsertInvoiceLineArgs>(
    incoming.map((l) => [l.lineNumber, l]),
  );

  // Close lines that disappeared from the vendor.
  for (const [lineNumber, row] of currentByLine) {
    if (!incomingByLine.has(lineNumber)) {
      await closeLineRow(client, row.id);
    }
  }

  // Insert / version-bump the incoming set.
  for (const incomingLine of incoming) {
    const existing = currentByLine.get(incomingLine.lineNumber);
    if (existing && rowMatchesIncoming(existing, incomingLine)) {
      // No change; skip the version bump (idempotent on identical re-imports).
      continue;
    }
    if (existing) {
      await closeLineRow(client, existing.id);
    }
    await insertLineRow(client, tenantId, invoiceId, incomingLine);
  }

  const after = await client.query<{ c: string }>(
    `SELECT count(*)::text AS c
       FROM external_invoice_lines
      WHERE invoice_id = $1 AND valid_until IS NULL`,
    [invoiceId],
  );
  return Number.parseInt(after.rows[0]?.c ?? '0', 10);
}

async function closeLineRow(client: PgClient, lineRowId: string): Promise<void> {
  await client.query(
    'UPDATE external_invoice_lines SET valid_until = now() WHERE id = $1 AND valid_until IS NULL',
    [lineRowId],
  );
}

async function insertLineRow(
  client: PgClient,
  tenantId: TenantId,
  invoiceId: ExternalInvoiceId,
  line: UpsertInvoiceLineArgs,
): Promise<void> {
  await client.query(
    `INSERT INTO external_invoice_lines (
        tenant_id, invoice_id, line_number,
        external_item_id, external_item_name, description,
        quantity, unit_price_cents, amount_cents, service_date
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      tenantId,
      invoiceId,
      line.lineNumber,
      line.externalItemId,
      line.externalItemName,
      line.description,
      line.quantity,
      line.unitPriceCents,
      line.amountCents,
      line.serviceDate,
    ],
  );
}

function rowMatchesIncoming(row: CurrentLineRow, incoming: UpsertInvoiceLineArgs): boolean {
  return (
    row.external_item_id === incoming.externalItemId &&
    row.external_item_name === incoming.externalItemName &&
    row.description === incoming.description &&
    parseQuantity(row.quantity) === incoming.quantity &&
    parseInt2(row.unit_price_cents) === incoming.unitPriceCents &&
    parseInt2(row.amount_cents) === incoming.amountCents &&
    row.service_date === incoming.serviceDate
  );
}

function parseQuantity(s: string | null): number | null {
  if (s === null) return null;
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

function parseInt2(s: string | null): number | null {
  if (s === null) return null;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : null;
}

export interface ListLinesOptions {
  // 'current' (default) returns only the active version of each line.
  // 'all' returns every version including closed ones; useful for
  // history views and audits.
  readonly version?: 'current' | 'all';
}
