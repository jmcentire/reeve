// Customer persistence — minimal CRUD for Sprint 1. Channel adapters add
// dedup logic in later sprints; this file provides the building blocks.

import type { Customer, CustomerId, CustomerStatus, TenantId } from '../domain/types.js';
import { customerId as toCustomerId, tenantId as toTenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

interface CreateCustomerInput {
  readonly displayName?: string | null;
  readonly notes?: string | null;
}

interface CustomerRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly display_name: string | null;
  readonly notes: string | null;
  readonly status: CustomerStatus;
  readonly merged_into_id: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

function rowToCustomer(row: CustomerRow): Customer {
  return {
    id: toCustomerId(row.id),
    tenantId: toTenantId(row.tenant_id),
    displayName: row.display_name,
    notes: row.notes,
    status: row.status,
    mergedIntoId: row.merged_into_id ? toCustomerId(row.merged_into_id) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function createCustomer(
  tenantId: TenantId,
  input: CreateCustomerInput = {},
): Promise<Customer> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<CustomerRow>(
      `INSERT INTO customers (tenant_id, display_name, notes)
       VALUES ($1, $2, $3)
       RETURNING id, tenant_id, display_name, notes, status, merged_into_id, created_at, updated_at`,
      [tenantId, input.displayName ?? null, input.notes ?? null],
    );
    const row = result.rows[0];
    if (!row) throw new Error('insert customer returned no row');
    return rowToCustomer(row);
  });
}

export async function getCustomerById(
  tenantId: TenantId,
  id: CustomerId,
): Promise<Customer | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<CustomerRow>(
      `SELECT id, tenant_id, display_name, notes, status, merged_into_id, created_at, updated_at
       FROM customers WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? rowToCustomer(row) : null;
  });
}

export async function listCustomers(tenantId: TenantId): Promise<readonly Customer[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<CustomerRow>(
      `SELECT id, tenant_id, display_name, notes, status, merged_into_id, created_at, updated_at
       FROM customers ORDER BY created_at DESC`,
    );
    return result.rows.map(rowToCustomer);
  });
}
