// Customer email association. citext-comparison; emails normalized to
// lowercase at insert. Used by the dedup logic when an inbound email
// arrives — we look up the customer by from-address.

import type { CustomerId, TenantId } from '../domain/types.js';
import { customerId as toCustomerId } from '../domain/types.js';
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
