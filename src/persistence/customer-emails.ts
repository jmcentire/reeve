// Customer email association. citext-comparison; emails normalized to
// lowercase at insert. Used by the dedup logic when an inbound email
// arrives — we look up the customer by from-address.

import type { Customer, CustomerId, TenantId } from '../domain/types.js';
import { customerId as toCustomerId } from '../domain/types.js';
import { createCustomer } from './customers.js';
import { withTenant } from './tenant-context.js';

export interface CustomerEmail {
  readonly id: string;
  readonly customerId: CustomerId;
  readonly email: string;
}

interface Row {
  readonly id: string;
  readonly customer_id: string;
  readonly email: string;
}

export async function findCustomerByEmail(
  tenantId: TenantId,
  email: string,
): Promise<CustomerEmail | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      'SELECT id, customer_id, email FROM customer_emails WHERE email = $1::citext LIMIT 1',
      [email.toLowerCase()],
    );
    const row = result.rows[0];
    return row ? { id: row.id, customerId: toCustomerId(row.customer_id), email: row.email } : null;
  });
}

export async function attachEmailToCustomer(
  tenantId: TenantId,
  customerId: CustomerId,
  email: string,
): Promise<CustomerEmail> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO customer_emails (tenant_id, customer_id, email)
       VALUES ($1, $2, $3::citext)
       ON CONFLICT (tenant_id, email) DO UPDATE SET customer_id = customer_emails.customer_id
       RETURNING id, customer_id, email`,
      [tenantId, customerId, email.toLowerCase()],
    );
    const row = result.rows[0];
    if (!row) throw new Error('attachEmailToCustomer returned no row');
    return { id: row.id, customerId: toCustomerId(row.customer_id), email: row.email };
  });
}

// Find a customer by their email address; if no match exists, create a
// new customer with the supplied display name (or the email itself when
// no display name is available) and attach the email. Cross-channel
// dedup hinges on this being the only path that creates a customer
// in response to an external identifier.
export interface FindOrCreateByEmailResult {
  readonly customerId: CustomerId;
  readonly customer: Customer;
  readonly created: boolean;
}

// Hints (displayName, notes) are *only* applied when creating a fresh
// customer. If the customer already exists, hints are ignored — the
// operator may have curated those fields after the original import,
// and re-imports must not overwrite that work.
export async function findOrCreateCustomerByEmail(
  tenantId: TenantId,
  email: string,
  displayNameHint: string | null = null,
  notesHint: string | null = null,
): Promise<FindOrCreateByEmailResult> {
  const existing = await findCustomerByEmail(tenantId, email);
  if (existing) {
    const customer = await loadCustomer(tenantId, existing.customerId);
    return { customerId: existing.customerId, customer, created: false };
  }
  const customer = await createCustomer(tenantId, {
    displayName: displayNameHint ?? email.toLowerCase(),
    notes: notesHint,
  });
  await attachEmailToCustomer(tenantId, customer.id, email);
  return { customerId: customer.id, customer, created: true };
}

interface CustomerRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly display_name: string | null;
  readonly notes: string | null;
  readonly status: 'active' | 'archived' | 'merged';
  readonly merged_into_id: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

async function loadCustomer(tenantId: TenantId, id: CustomerId): Promise<Customer> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<CustomerRow>(
      `SELECT id, tenant_id, display_name, notes, status, merged_into_id, created_at, updated_at
         FROM customers WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`customer ${id} not found in tenant ${tenantId}`);
    return {
      id: toCustomerId(row.id),
      tenantId: row.tenant_id as TenantId,
      displayName: row.display_name,
      notes: row.notes,
      status: row.status,
      mergedIntoId: row.merged_into_id ? toCustomerId(row.merged_into_id) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
}
