// External payment persistence. Bitemporal: every material change to a
// payment closes the current row (valid_until=now()) and inserts a new
// version. Tenant-scoped via RLS.
//
// Re-imports of unchanged payments are no-ops — the material-diff
// check skips the version bump when the incoming row equals the
// current one in every relevant field. This means polling fetchers
// (a hypothetical "pull last 24h of charges" cron) don't churn audit
// noise on idempotent runs.

import type { CustomerId, TenantId } from '../domain/types.js';
import { canonicalJson } from './event-chain.js';
import { withTenant } from './tenant-context.js';

declare const paymentBrand: unique symbol;
export type ExternalPaymentId = string & { readonly [paymentBrand]: 'ExternalPaymentId' };
export const externalPaymentId = (s: string): ExternalPaymentId => s as ExternalPaymentId;

export type PaymentStatus =
  | 'succeeded'
  | 'pending'
  | 'failed'
  | 'refunded'
  | 'partially_refunded'
  | 'canceled'
  | 'unknown';

export interface ExternalPayment {
  readonly id: ExternalPaymentId;
  readonly tenantId: TenantId;
  readonly externalVendor: string;
  readonly externalId: string;
  readonly customerId: CustomerId | null;
  readonly externalCustomerId: string | null;
  readonly amountCents: number;
  readonly currency: string;
  readonly status: PaymentStatus;
  readonly description: string | null;
  readonly occurredAt: Date;
  readonly refundedAmountCents: number;
  readonly validFrom: Date;
  readonly validUntil: Date | null;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly external_vendor: string;
  readonly external_id: string;
  readonly customer_id: string | null;
  readonly external_customer_id: string | null;
  readonly amount_cents: string;
  readonly currency: string;
  readonly status: PaymentStatus;
  readonly description: string | null;
  readonly occurred_at: Date;
  readonly refunded_amount_cents: string;
  readonly valid_from: Date;
  readonly valid_until: Date | null;
}

function rowToPayment(row: Row): ExternalPayment {
  return {
    id: externalPaymentId(row.id),
    tenantId: row.tenant_id as TenantId,
    externalVendor: row.external_vendor,
    externalId: row.external_id,
    customerId: row.customer_id ? (row.customer_id as CustomerId) : null,
    externalCustomerId: row.external_customer_id,
    amountCents: Number.parseInt(row.amount_cents, 10),
    currency: row.currency,
    status: row.status,
    description: row.description,
    occurredAt: row.occurred_at,
    refundedAmountCents: Number.parseInt(row.refunded_amount_cents, 10),
    validFrom: row.valid_from,
    validUntil: row.valid_until,
  };
}

export interface UpsertPaymentArgs {
  readonly externalVendor: string;
  readonly externalId: string;
  readonly customerId: CustomerId | null;
  readonly externalCustomerId: string | null;
  readonly amountCents: number;
  readonly currency: string;
  readonly status: PaymentStatus;
  readonly description: string | null;
  readonly occurredAt: Date;
  readonly refundedAmountCents: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface UpsertPaymentResult {
  readonly payment: ExternalPayment;
  readonly action: 'inserted' | 'unchanged' | 'versioned';
}

// Versioned upsert. Three outcomes:
//   - 'inserted'   — no current row existed; we inserted the first.
//   - 'unchanged'  — current row matches incoming materially; no-op.
//   - 'versioned'  — current row differs; close it and insert new.
export async function upsertExternalPayment(
  tenantId: TenantId,
  args: UpsertPaymentArgs,
): Promise<UpsertPaymentResult> {
  // withTenant already opens a single BEGIN/COMMIT transaction and sets the
  // transaction-local app.current_tenant_id GUC; the check-then-write below
  // is atomic within it. Issuing our own BEGIN/COMMIT here would COMMIT
  // withTenant's transaction early and drop the tenant GUC (RLS then fails
  // closed for any later statement), so we run directly on the client and
  // let withTenant own the transaction boundary and rollback-on-throw.
  return withTenant(tenantId, async (client) => {
    const currentResult = await client.query<Row & { raw: unknown }>(
      `SELECT id, tenant_id, external_vendor, external_id,
              customer_id, external_customer_id,
              amount_cents::text AS amount_cents,
              currency, status, description, occurred_at,
              refunded_amount_cents::text AS refunded_amount_cents,
              valid_from, valid_until, raw
         FROM external_payments
        WHERE external_vendor = $1 AND external_id = $2
          AND valid_until IS NULL`,
      [args.externalVendor, args.externalId],
    );
    const current = currentResult.rows[0];

    if (current && !paymentMaterialDiff(current, args)) {
      // No-op: the operator (or the cron) re-imported a payment
      // that hasn't changed since last time.
      return { payment: rowToPayment(current), action: 'unchanged' };
    }

    if (current) {
      // Close the current version before inserting the new one.
      await client.query(
        'UPDATE external_payments SET valid_until = now() WHERE id = $1 AND valid_until IS NULL',
        [current.id],
      );
    }

    const inserted = await client.query<Row & { raw: unknown }>(
      `INSERT INTO external_payments (
          tenant_id, external_vendor, external_id,
          customer_id, external_customer_id,
          amount_cents, currency, status, description,
          occurred_at, refunded_amount_cents, raw
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        RETURNING id, tenant_id, external_vendor, external_id,
                  customer_id, external_customer_id,
                  amount_cents::text AS amount_cents,
                  currency, status, description, occurred_at,
                  refunded_amount_cents::text AS refunded_amount_cents,
                  valid_from, valid_until, raw`,
      [
        tenantId,
        args.externalVendor,
        args.externalId,
        args.customerId,
        args.externalCustomerId,
        args.amountCents,
        args.currency,
        args.status,
        args.description,
        args.occurredAt,
        args.refundedAmountCents,
        args.raw,
      ],
    );
    const newRow = inserted.rows[0];
    if (!newRow) throw new Error('upsertExternalPayment returned no row');

    return {
      payment: rowToPayment(newRow),
      action: current ? 'versioned' : 'inserted',
    };
  });
}

// Returns true if any vendor-sourced field has changed materially.
// customer_id is excluded — it's reeve's local interpretation
// (back-fillable via the import-records ledger), same as invoices.
function paymentMaterialDiff(
  current: Row & { raw: unknown },
  incoming: UpsertPaymentArgs,
): boolean {
  if (current.external_customer_id !== incoming.externalCustomerId) return true;
  if (Number.parseInt(current.amount_cents, 10) !== incoming.amountCents) return true;
  if (current.currency !== incoming.currency) return true;
  if (current.status !== incoming.status) return true;
  if (current.description !== incoming.description) return true;
  if (current.occurred_at.getTime() !== incoming.occurredAt.getTime()) return true;
  if (Number.parseInt(current.refunded_amount_cents, 10) !== incoming.refundedAmountCents) {
    return true;
  }
  // Canonical compare: JSONB does not preserve key order, so a stored `raw`
  // whose keys are ordered differently from the incoming payload must not be
  // read as a change. canonicalJson sorts keys at every nesting level, so an
  // unchanged (merely reordered) record does not churn a new bitemporal
  // version on every poll.
  if (canonicalJson(current.raw ?? null) !== canonicalJson(incoming.raw)) return true;
  return false;
}

export interface ListPaymentsOptions {
  readonly version?: 'current' | 'all';
}

export async function getExternalPaymentByExternalId(
  tenantId: TenantId,
  externalVendor: string,
  externalId: string,
): Promise<ExternalPayment | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT id, tenant_id, external_vendor, external_id,
              customer_id, external_customer_id,
              amount_cents::text AS amount_cents,
              currency, status, description, occurred_at,
              refunded_amount_cents::text AS refunded_amount_cents,
              valid_from, valid_until
         FROM external_payments
        WHERE external_vendor = $1 AND external_id = $2
          AND valid_until IS NULL`,
      [externalVendor, externalId],
    );
    const row = result.rows[0];
    return row ? rowToPayment(row) : null;
  });
}

export async function listPaymentVersions(
  tenantId: TenantId,
  externalVendor: string,
  externalId: string,
): Promise<readonly ExternalPayment[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT id, tenant_id, external_vendor, external_id,
              customer_id, external_customer_id,
              amount_cents::text AS amount_cents,
              currency, status, description, occurred_at,
              refunded_amount_cents::text AS refunded_amount_cents,
              valid_from, valid_until
         FROM external_payments
        WHERE external_vendor = $1 AND external_id = $2
        ORDER BY valid_from ASC`,
      [externalVendor, externalId],
    );
    return result.rows.map(rowToPayment);
  });
}

export async function listPaymentsForCustomer(
  tenantId: TenantId,
  customerId: CustomerId,
  options: ListPaymentsOptions = {},
): Promise<readonly ExternalPayment[]> {
  const version = options.version ?? 'current';
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT id, tenant_id, external_vendor, external_id,
              customer_id, external_customer_id,
              amount_cents::text AS amount_cents,
              currency, status, description, occurred_at,
              refunded_amount_cents::text AS refunded_amount_cents,
              valid_from, valid_until
         FROM external_payments
        WHERE customer_id = $1
          ${version === 'current' ? 'AND valid_until IS NULL' : ''}
        ORDER BY occurred_at DESC, valid_from DESC`,
      [customerId],
    );
    return result.rows.map(rowToPayment);
  });
}

// Back-fill customer_id on payments that arrived before their Stripe
// customer was imported. Sister function to backfillInvoiceCustomerLinks.
// Touches only currently-valid rows; closed versions remain frozen
// with whatever customer_id they had at close time.
export async function backfillPaymentCustomerLinks(
  tenantId: TenantId,
  externalVendor: string,
  externalCustomerId: string,
  customerId: CustomerId,
): Promise<number> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<{ count: string }>(
      `WITH upd AS (
         UPDATE external_payments
            SET customer_id = $3
          WHERE external_vendor = $1
            AND external_customer_id = $2
            AND customer_id IS NULL
            AND valid_until IS NULL
          RETURNING id
       )
       SELECT count(*)::text AS count FROM upd`,
      [externalVendor, externalCustomerId, customerId],
    );
    return Number.parseInt(result.rows[0]?.count ?? '0', 10);
  });
}
