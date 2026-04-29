// Stripe Connect importer implementation. Wraps the @stripe/stripe-node
// SDK with the operator's connected_account_id pulled from the signet
// vault. Every Stripe API call passes the {stripeAccount} option so
// the request runs against the operator's data rather than the
// platform's.
//
// Pagination follows Stripe's cursor convention: pass `starting_after:
// '<record_id>'` to continue past the last record of the previous page.
// The cursor we round-trip is the last record's external_id.

import Stripe from 'stripe';
import type { TenantId } from '../../domain/types.js';
import type { SignetClient } from '../../signet/interface.js';
import type {
  FetchStripeCustomersArgs,
  FetchStripeCustomersResult,
  FetchStripePaymentsArgs,
  FetchStripePaymentsResult,
  StripeCustomer,
  StripeImporter,
  StripePayment,
} from './stripe-imports-interface.js';

const VENDOR = 'stripe';
const CONNECTED_ACCOUNT_KEY = 'connected_account_id';
const DEFAULT_PAGE_SIZE = 100; // Stripe max
const SDK_API_VERSION: Stripe.LatestApiVersion = '2025-02-24.acacia';

export interface StripeImporterConfig {
  readonly secretKey: string;
  readonly signet: SignetClient;
  // Optional override for tests — replaces the SDK with a minimal
  // stand-in that exposes only customers.list and charges.list. The
  // override exists because the Stripe SDK is too large to mock
  // through fetch interception cleanly.
  readonly clientOverride?: StripeClientFacade;
}

// Minimal facade over the Stripe SDK surface we actually use. Tests
// implement this directly without instantiating Stripe.
export interface StripeClientFacade {
  customersList(
    params: Stripe.CustomerListParams,
    options: Stripe.RequestOptions,
  ): Promise<Stripe.ApiList<Stripe.Customer>>;
  chargesList(
    params: Stripe.ChargeListParams,
    options: Stripe.RequestOptions,
  ): Promise<Stripe.ApiList<Stripe.Charge>>;
}

export class StripeConnectImporter implements StripeImporter {
  private readonly client: StripeClientFacade;

  constructor(private readonly config: StripeImporterConfig) {
    this.client = config.clientOverride ?? buildDefaultClient(config.secretKey);
  }

  async fetchCustomers(args: FetchStripeCustomersArgs): Promise<FetchStripeCustomersResult> {
    const account = await this.connectedAccountFor(args.tenantId);
    const limit = clamp(args.pageSize ?? DEFAULT_PAGE_SIZE, 1, 100);
    const params: Stripe.CustomerListParams = { limit };
    if (args.cursor) params.starting_after = args.cursor;

    const page = await this.client.customersList(params, { stripeAccount: account });
    const customers = page.data.map(parseStripeCustomer);
    const last = page.data[page.data.length - 1];
    return {
      customers,
      nextCursor: page.has_more && last ? last.id : null,
      hasMore: page.has_more,
    };
  }

  async fetchPayments(args: FetchStripePaymentsArgs): Promise<FetchStripePaymentsResult> {
    const account = await this.connectedAccountFor(args.tenantId);
    const limit = clamp(args.pageSize ?? DEFAULT_PAGE_SIZE, 1, 100);
    const params: Stripe.ChargeListParams = { limit };
    if (args.cursor) params.starting_after = args.cursor;

    const page = await this.client.chargesList(params, { stripeAccount: account });
    const payments = page.data.map(parseStripeCharge);
    const last = page.data[page.data.length - 1];
    return {
      payments,
      nextCursor: page.has_more && last ? last.id : null,
      hasMore: page.has_more,
    };
  }

  private async connectedAccountFor(tenantId: TenantId): Promise<string> {
    const cred = await this.config.signet.get(tenantId, VENDOR, CONNECTED_ACCOUNT_KEY);
    if (!cred) {
      throw new Error(
        `stripe importer: no connected_account_id in vault for tenant ${tenantId}; the operator may not have completed Stripe Connect onboarding`,
      );
    }
    return cred.value;
  }
}

function buildDefaultClient(secretKey: string): StripeClientFacade {
  const sdk = new Stripe(secretKey, { apiVersion: SDK_API_VERSION });
  return {
    customersList: (params, options) => sdk.customers.list(params, options),
    chargesList: (params, options) => sdk.charges.list(params, options),
  };
}

export function parseStripeCustomer(raw: Stripe.Customer): StripeCustomer {
  return {
    externalId: raw.id,
    email: normalize(raw.email),
    name: raw.name ?? null,
    phone: raw.phone ?? null,
    description: raw.description ?? null,
    metaCreatedAt: typeof raw.created === 'number' ? new Date(raw.created * 1000) : null,
    raw: trimRawCustomer(raw),
  };
}

export function parseStripeCharge(raw: Stripe.Charge): StripePayment {
  return {
    externalId: raw.id,
    externalCustomerId:
      typeof raw.customer === 'string' ? raw.customer : (raw.customer?.id ?? null),
    amountCents: raw.amount,
    currency: raw.currency,
    status: deriveChargeStatus(raw),
    description: raw.description ?? null,
    occurredAt: new Date(raw.created * 1000),
    refundedAmountCents: raw.amount_refunded ?? 0,
    raw: trimRawCharge(raw),
  };
}

function deriveChargeStatus(raw: Stripe.Charge): StripePayment['status'] {
  if (raw.status === 'succeeded') {
    if (raw.refunded === true) return 'refunded';
    if ((raw.amount_refunded ?? 0) > 0) return 'partially_refunded';
    return 'succeeded';
  }
  if (raw.status === 'pending') return 'pending';
  if (raw.status === 'failed') return 'failed';
  return 'unknown';
}

function trimRawCustomer(raw: Stripe.Customer): Record<string, unknown> {
  const { id, email, name, phone, description, created, metadata } = raw;
  return { id, email, name, phone, description, created, metadata };
}

function trimRawCharge(raw: Stripe.Charge): Record<string, unknown> {
  const {
    id,
    amount,
    amount_refunded,
    currency,
    customer,
    description,
    status,
    refunded,
    created,
    metadata,
  } = raw;
  return {
    id,
    amount,
    amount_refunded,
    currency,
    customer,
    description,
    status,
    refunded,
    created,
    metadata,
  };
}

function normalize(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}
