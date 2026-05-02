// Inventory persistence. Per-tenant catalog of items the operator has
// on hand at the warehouse / shop. The Scheduler agent consults this
// before proposing a Home Depot pickup run; if all required supplies
// are stocked, no pickup stop is needed.
//
// Shape note: the agent matches by name (case-insensitive) — the
// real-world use case is "do we have a P-trap?", not "do we have SKU
// 8829-A?". An optional sku field is captured for operator
// bookkeeping but is not used for matching today.

import type { TenantId } from '../domain/types.js';
import { withTenant } from './tenant-context.js';

export interface InventoryItem {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly name: string;
  readonly sku: string | null;
  readonly onHand: number;
  readonly defaultSource: string | null;
  readonly notes: string | null;
}

interface InventoryRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly name: string;
  readonly sku: string | null;
  readonly on_hand: number;
  readonly default_source: string | null;
  readonly notes: string | null;
}

const COLUMNS = 'id, tenant_id, name, sku, on_hand, default_source, notes';

function rowToItem(row: InventoryRow): InventoryItem {
  return {
    id: row.id,
    tenantId: row.tenant_id as TenantId,
    name: row.name,
    sku: row.sku,
    onHand: row.on_hand,
    defaultSource: row.default_source,
    notes: row.notes,
  };
}

export interface UpsertInventoryItemArgs {
  readonly name: string;
  readonly sku?: string | null;
  readonly onHand: number;
  readonly defaultSource?: string | null;
  readonly notes?: string | null;
}

// Upsert by (tenant_id, name). Operator-driven inventory: re-running
// with a new on_hand count overwrites the previous reading. Negative
// on_hand is rejected by the CHECK constraint at insert time.
export async function upsertInventoryItem(
  tenantId: TenantId,
  args: UpsertInventoryItemArgs,
): Promise<InventoryItem> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<InventoryRow>(
      `INSERT INTO inventory_items (
          tenant_id, name, sku, on_hand, default_source, notes
        )
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (tenant_id, name) DO UPDATE
          SET sku = COALESCE(EXCLUDED.sku, inventory_items.sku),
              on_hand = EXCLUDED.on_hand,
              default_source = COALESCE(EXCLUDED.default_source, inventory_items.default_source),
              notes = COALESCE(EXCLUDED.notes, inventory_items.notes)
        RETURNING ${COLUMNS}`,
      [
        tenantId,
        args.name,
        args.sku ?? null,
        args.onHand,
        args.defaultSource ?? null,
        args.notes ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('upsert inventory item returned no row');
    return rowToItem(row);
  });
}

// Case-insensitive lookup by name. Returns null when the operator has
// never told reeve about this item; the Scheduler treats null as
// "unknown — assume needs pickup."
export async function getInventoryItemByName(
  tenantId: TenantId,
  name: string,
): Promise<InventoryItem | null> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<InventoryRow>(
      `SELECT ${COLUMNS}
         FROM inventory_items
        WHERE lower(name) = lower($1)
        LIMIT 1`,
      [name],
    );
    const row = result.rows[0];
    return row ? rowToItem(row) : null;
  });
}

// Bulk lookup. Returns one row per matched name (case-insensitive);
// names that aren't on file are simply absent from the result. The
// caller does the diff to find "needs pickup."
export async function getInventoryItemsByNames(
  tenantId: TenantId,
  names: readonly string[],
): Promise<readonly InventoryItem[]> {
  if (names.length === 0) return [];
  return withTenant(tenantId, async (client) => {
    const lowered = names.map((n) => n.toLowerCase());
    const result = await client.query<InventoryRow>(
      `SELECT ${COLUMNS}
         FROM inventory_items
        WHERE lower(name) = ANY($1::text[])`,
      [lowered],
    );
    return result.rows.map(rowToItem);
  });
}

export async function listInventoryItems(tenantId: TenantId): Promise<readonly InventoryItem[]> {
  return withTenant(tenantId, async (client) => {
    const result = await client.query<InventoryRow>(
      `SELECT ${COLUMNS}
         FROM inventory_items
        ORDER BY lower(name) ASC`,
    );
    return result.rows.map(rowToItem);
  });
}
