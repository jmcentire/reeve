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

// Upsert the invoice header and replace its lines wholesale. The
// header upsert keys on (tenant, vendor, external_id); lines are
// DELETEd then INSERTed under the resulting invoice_id. Wrapped in a
// transaction so a partial failure leaves the prior state intact.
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

      // Replace lines wholesale so re-imports stay in sync with QBO.
      await client.query('DELETE FROM external_invoice_lines WHERE invoice_id = $1', [invoice.id]);
      for (const line of args.lines) {
        await client.query(
          `INSERT INTO external_invoice_lines (
              tenant_id, invoice_id, line_number,
              external_item_id, external_item_name, description,
              quantity, unit_price_cents, amount_cents, service_date
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            tenantId,
            invoice.id,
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
      await client.query('COMMIT');
      return { invoice, action, lineCount: args.lines.length };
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
): Promise<readonly ExternalInvoiceLine[]> {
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
        ORDER BY line_number ASC`,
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
