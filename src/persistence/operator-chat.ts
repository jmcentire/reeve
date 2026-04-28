// Operator chat persistence. Append-only turns of (role, content,
// payload, optional action_id). Tenant-scoped via RLS. The chat thread
// is per (tenant, operator) — multiple operators eventually have
// distinct threads; v0 has one operator per tenant so the partition by
// operator_id is forward-compat rather than load-bearing.

import type { OperatorId, TenantId } from '../domain/types.js';
import type { ActionId } from './actions.js';
import { withTenant } from './tenant-context.js';

declare const turnBrand: unique symbol;
export type ChatTurnId = string & { readonly [turnBrand]: 'ChatTurnId' };
export const chatTurnId = (s: string): ChatTurnId => s as ChatTurnId;

export type ChatRole = 'operator' | 'agent' | 'system';

export interface ChatTurn {
  readonly id: ChatTurnId;
  readonly tenantId: TenantId;
  readonly operatorId: OperatorId;
  readonly role: ChatRole;
  readonly content: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly actionId: ActionId | null;
  readonly createdAt: Date;
}

interface Row {
  readonly id: string;
  readonly tenant_id: string;
  readonly operator_id: string;
  readonly role: ChatRole;
  readonly content: string;
  readonly payload: Record<string, unknown>;
  readonly action_id: string | null;
  readonly created_at: Date;
}

function rowToTurn(row: Row): ChatTurn {
  return {
    id: chatTurnId(row.id),
    tenantId: row.tenant_id as TenantId,
    operatorId: row.operator_id as OperatorId,
    role: row.role,
    content: row.content,
    payload: row.payload,
    actionId: row.action_id ? (row.action_id as ActionId) : null,
    createdAt: row.created_at,
  };
}

export interface AppendTurnArgs {
  readonly operatorId: OperatorId;
  readonly role: ChatRole;
  readonly content: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly actionId?: ActionId | null;
}

export async function appendChatTurn(tenantId: TenantId, args: AppendTurnArgs): Promise<ChatTurn> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<Row>(
      `INSERT INTO operator_chat_turns
          (tenant_id, operator_id, role, content, payload, action_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, tenant_id, operator_id, role, content, payload, action_id, created_at`,
      [
        tenantId,
        args.operatorId,
        args.role,
        args.content,
        args.payload ?? {},
        args.actionId ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('appendChatTurn returned no row');
    return rowToTurn(row);
  });
}

export interface ListChatTurnsOptions {
  readonly limit?: number; // default 50
  // 'asc' returns oldest first (chat-natural rendering); 'desc' newest first.
  readonly direction?: 'asc' | 'desc';
}

export async function listChatTurns(
  tenantId: TenantId,
  operatorId: OperatorId,
  options: ListChatTurnsOptions = {},
): Promise<readonly ChatTurn[]> {
  const limit = options.limit ?? 50;
  const direction = options.direction ?? 'asc';
  return withTenant(tenantId, async (client) => {
    if (direction === 'asc') {
      // Oldest-first within the most recent N turns: subquery selects
      // the latest N descending, outer query re-sorts ascending.
      const result = await client.query<Row>(
        `SELECT id, tenant_id, operator_id, role, content, payload, action_id, created_at
           FROM (
             SELECT *
               FROM operator_chat_turns
              WHERE operator_id = $1
              ORDER BY created_at DESC
              LIMIT $2
           ) recent
          ORDER BY created_at ASC`,
        [operatorId, limit],
      );
      return result.rows.map(rowToTurn);
    }
    const result = await client.query<Row>(
      `SELECT id, tenant_id, operator_id, role, content, payload, action_id, created_at
         FROM operator_chat_turns
        WHERE operator_id = $1
        ORDER BY created_at DESC
        LIMIT $2`,
      [operatorId, limit],
    );
    return result.rows.map(rowToTurn);
  });
}
