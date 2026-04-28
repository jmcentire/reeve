// QuickBooks Online importer. Tenant-scoped — uses the tenant's stored
// Intuit OAuth tokens (and realmId) from the signet vault.
//
// Resources covered today: customers (7a), invoices + lines (7b). The
// interface grows by adding `fetchX` methods rather than introducing a
// resource-per-class hierarchy — keeps the call sites uniform.

import type { TenantId } from '../../domain/types.js';

export interface QBOCustomer {
  readonly externalId: string; // QBO Customer.Id
  readonly displayName: string | null;
  readonly companyName: string | null;
  readonly emailAddress: string | null; // primary email (QBO PrimaryEmailAddr.Address)
  readonly phoneNumber: string | null; // free-form phone string
  readonly billingAddress: QBOBillingAddress | null;
  readonly active: boolean; // QBO Active flag
  readonly notes: string | null; // QBO Notes free-form
  // Vendor's update timestamp; cursor-friendly for incremental imports.
  readonly metaUpdatedAt: Date | null;
  // Trimmed snapshot of the source payload for audit; we drop large
  // sub-arrays the importer doesn't care about.
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface QBOBillingAddress {
  readonly line1: string | null;
  readonly line2: string | null;
  readonly city: string | null;
  readonly stateRegion: string | null;
  readonly postalCode: string | null;
  readonly country: string | null;
}

export interface FetchQBOCustomersArgs {
  readonly tenantId: TenantId;
  // Soft cap on customers per page (QBO supports 1–1000).
  readonly pageSize?: number;
  // Resume cursor — opaque string round-tripped from a previous fetch.
  // null on first call. The adapter uses it to drive QBO's pagination.
  readonly cursor?: string | null;
}

export interface FetchQBOCustomersResult {
  readonly customers: readonly QBOCustomer[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

export interface QBOInvoiceLine {
  readonly lineNumber: number; // QBO Line.LineNum (1-indexed)
  readonly externalItemId: string | null; // QBO ItemRef.value
  readonly externalItemName: string | null; // QBO ItemRef.name (denormalized)
  readonly description: string | null;
  readonly quantity: number | null;
  readonly unitPriceCents: number | null;
  readonly amountCents: number;
  readonly serviceDate: string | null; // YYYY-MM-DD
}

export interface QBOInvoice {
  readonly externalId: string; // QBO Invoice.Id
  readonly docNumber: string | null; // operator-visible invoice number
  readonly externalCustomerId: string | null; // QBO CustomerRef.value
  readonly txnDate: string | null; // YYYY-MM-DD
  readonly dueDate: string | null; // YYYY-MM-DD
  readonly totalCents: number;
  readonly balanceCents: number;
  // 'paid' if Balance == 0; 'partial' if 0 < Balance < TotalAmt;
  // 'unpaid' if Balance == TotalAmt; 'void' if QBO flagged it; 'unknown'
  // when neither field was decodable.
  readonly status: 'paid' | 'partial' | 'unpaid' | 'void' | 'unknown';
  readonly metaUpdatedAt: Date | null;
  readonly lines: readonly QBOInvoiceLine[];
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface FetchQBOInvoicesArgs {
  readonly tenantId: TenantId;
  readonly pageSize?: number;
  readonly cursor?: string | null;
}

export interface FetchQBOInvoicesResult {
  readonly invoices: readonly QBOInvoice[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

export interface QBOImporter {
  fetchCustomers(args: FetchQBOCustomersArgs): Promise<FetchQBOCustomersResult>;
  fetchInvoices(args: FetchQBOInvoicesArgs): Promise<FetchQBOInvoicesResult>;
}
