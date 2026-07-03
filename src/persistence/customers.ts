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

// A scannable roster row for the operator customers list. One primary contact
// (first email, else first phone) and the last activity timestamp (most recent
// message, falling back to when the customer was created) so the operator can
// triage at a glance without opening each profile.
export interface CustomerListItem {
  readonly id: CustomerId;
  readonly displayName: string | null;
  readonly status: CustomerStatus;
  readonly primaryContact: string | null;
  readonly lastActivityAt: Date | null;
  readonly createdAt: Date;
}

interface CustomerListRow {
  readonly id: string;
  readonly display_name: string | null;
  readonly status: CustomerStatus;
  readonly primary_email: string | null;
  readonly primary_phone: string | null;
  readonly last_activity_at: Date | null;
  readonly created_at: Date;
}

/**
 * The tenant's customers as a compact roster, most-recently-active first.
 * Merged aliases are folded away (status = 'merged' excluded) so the list shows
 * one row per real customer. Tenant-scoped via withTenant/RLS; a single query
 * (no N+1) with correlated sub-selects for the primary contact + last activity.
 */
export async function listCustomerSummaries(
  tenantId: TenantId,
  limit = 500,
): Promise<readonly CustomerListItem[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<CustomerListRow>(
      `SELECT id, display_name, status, primary_email, primary_phone, last_activity_at, created_at
         FROM (
           SELECT
             c.id,
             c.display_name,
             c.status,
             c.created_at,
             (SELECT ce.email::text FROM customer_emails ce
                WHERE ce.customer_id = c.id ORDER BY ce.created_at ASC LIMIT 1) AS primary_email,
             (SELECT cp.phone_e164 FROM customer_phones cp
                WHERE cp.customer_id = c.id ORDER BY cp.created_at ASC LIMIT 1) AS primary_phone,
             (SELECT max(COALESCE(m.received_at, m.created_at)) FROM messages m
                WHERE m.customer_id = c.id) AS last_activity_at
           FROM customers c
           WHERE c.status <> 'merged'
         ) t
        ORDER BY COALESCE(t.last_activity_at, t.created_at) DESC
        LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => ({
      id: toCustomerId(row.id),
      displayName: row.display_name,
      status: row.status,
      primaryContact: row.primary_email ?? row.primary_phone,
      lastActivityAt: row.last_activity_at,
      createdAt: row.created_at,
    }));
  });
}
