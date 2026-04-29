// Stripe Connect importer. Tenant-scoped — uses the operator's
// connected_account_id stored in the signet vault under
// (stripe, 'connected_account_id'). All Stripe calls are made with
// the connected account context so we read the operator's data, not
// the platform's.
//
// Two resources today: customers (to dedup against reeve customers
// via email) and charges (the historical revenue signal the pricing-
// model agent will read). Subscriptions / invoices / payouts arrive
// later if a design partner needs them.

import type { TenantId } from '../../domain/types.js';

export interface StripeCustomer {
  readonly externalId: string; // 'cus_xxx'
  readonly email: string | null; // lowercased
  readonly name: string | null;
  readonly phone: string | null;
  readonly description: string | null;
  readonly metaCreatedAt: Date | null;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface StripePayment {
  readonly externalId: string; // 'ch_xxx' or 'pi_xxx'
  readonly externalCustomerId: string | null; // 'cus_xxx'
  readonly amountCents: number;
  readonly currency: string; // lowercase ISO-4217
  readonly status:
    | 'succeeded'
    | 'pending'
    | 'failed'
    | 'refunded'
    | 'partially_refunded'
    | 'canceled'
    | 'unknown';
  readonly description: string | null;
  readonly occurredAt: Date; // charge.created
  readonly refundedAmountCents: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface FetchStripeCustomersArgs {
  readonly tenantId: TenantId;
  readonly pageSize?: number;
  // Stripe's pagination cursor is a record id ('cus_xxx') passed via
  // starting_after. Round-tripped opaquely.
  readonly cursor?: string | null;
}

export interface FetchStripeCustomersResult {
  readonly customers: readonly StripeCustomer[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

export interface FetchStripePaymentsArgs {
  readonly tenantId: TenantId;
  readonly pageSize?: number;
  readonly cursor?: string | null;
}

export interface FetchStripePaymentsResult {
  readonly payments: readonly StripePayment[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

export interface StripeImporter {
  fetchCustomers(args: FetchStripeCustomersArgs): Promise<FetchStripeCustomersResult>;
  fetchPayments(args: FetchStripePaymentsArgs): Promise<FetchStripePaymentsResult>;
}
