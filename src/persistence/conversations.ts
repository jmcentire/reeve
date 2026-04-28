// Conversation persistence. Customer-keyed; channel-tagged via the
// individual messages. External-thread linkage (via external_thread_id +
// external_thread_vendor) lets us reuse a Gmail thread → reeve
// conversation mapping across polls.

import type { CustomerId, TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

declare const conversationBrand: unique symbol;
export type ConversationId = string & { readonly [conversationBrand]: 'ConversationId' };
export const conversationId = (s: string): ConversationId => s as ConversationId;

export interface Conversation {
  readonly id: ConversationId;
  readonly tenantId: TenantId;
  readonly customerId: CustomerId;
  readonly status: 'active' | 'archived';
  readonly externalThreadId: string | null;
  readonly externalThreadVendor: string | null;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly customer_id: string;
  readonly status: 'active' | 'archived';
  readonly external_thread_id: string | null;
  readonly external_thread_vendor: string | null;
}

function rowToConversation(row: Row): Conversation {
  return {
    id: conversationId(row.id),
    tenantId: row.tenant_id as TenantId,
    customerId: row.customer_id as CustomerId,
    status: row.status,
    externalThreadId: row.external_thread_id,
    externalThreadVendor: row.external_thread_vendor,
  };
}

export async function getConversationById(
  tenantId: TenantId,
  id: ConversationId,
): Promise<Conversation | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT id, tenant_id, customer_id, status, external_thread_id, external_thread_vendor
         FROM conversations
        WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? rowToConversation(row) : null;
  });
}

export async function findConversationByExternalThread(
  tenantId: TenantId,
  vendor: string,
  externalThreadId: string,
): Promise<Conversation | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `SELECT id, tenant_id, customer_id, status, external_thread_id, external_thread_vendor
         FROM conversations
        WHERE external_thread_vendor = $1 AND external_thread_id = $2
        LIMIT 1`,
      [vendor, externalThreadId],
    );
    const row = result.rows[0];
    return row ? rowToConversation(row) : null;
  });
}

export async function createConversation(
  tenantId: TenantId,
  args: {
    customerId: CustomerId;
    externalThreadId?: string | null;
    externalThreadVendor?: string | null;
  },
): Promise<Conversation> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO conversations
          (tenant_id, customer_id, external_thread_id, external_thread_vendor)
       VALUES ($1, $2, $3, $4)
       RETURNING id, tenant_id, customer_id, status, external_thread_id, external_thread_vendor`,
      [tenantId, args.customerId, args.externalThreadId ?? null, args.externalThreadVendor ?? null],
    );
    const row = result.rows[0];
    if (!row) throw new Error('createConversation returned no row');
    return rowToConversation(row);
  });
}
