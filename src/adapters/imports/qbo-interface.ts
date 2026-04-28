// QuickBooks Online importer. Tenant-scoped — uses the tenant's stored
// Intuit OAuth tokens (and realmId) from the signet vault.
//
// v0 covers customers; invoices + line items land in 7b. The interface
// is shaped so a single implementation can grow into multiple resource
// types via additional `fetchX` methods, rather than introducing a
// resource-per-class hierarchy.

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

export interface QBOImporter {
  fetchCustomers(args: FetchQBOCustomersArgs): Promise<FetchQBOCustomersResult>;
}
