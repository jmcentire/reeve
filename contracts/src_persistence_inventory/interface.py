# === Inventory Persistence (src_persistence_inventory) v1 ===
#  Dependencies: ../domain/types, ./tenant-context
# Per-tenant catalog of items the operator has on hand at the warehouse/shop. The Scheduler agent consults this before proposing a Home Depot pickup run; if all required supplies are stocked, no pickup stop is needed. Matching is case-insensitive by item name (e.g., 'P-trap'), not SKU.

# Module invariants:
#   - COLUMNS constant defines query projection: 'id, tenant_id, name, sku, on_hand, default_source, notes'
#   - All queries use case-insensitive name matching via lower()
#   - Unique constraint on (tenant_id, name) enforced at database level
#   - All database operations are scoped by tenant via withTenant wrapper
#   - on_hand cannot be negative (CHECK constraint at database level)

class InventoryItem:
    """Domain model of an inventory item with tenant isolation"""
    id: string                               # required, Unique identifier
    tenantId: TenantId                       # required, Owning tenant
    name: string                             # required, Item name, used for case-insensitive matching
    sku: string | null                       # required, Optional SKU for operator bookkeeping (not used for matching)
    onHand: number                           # required, Current quantity on hand
    defaultSource: string | null             # required, Optional default supplier/source
    notes: string | null                     # required, Optional operator notes

class InventoryRow:
    """Database row shape from inventory_items table (snake_case)"""
    id: string                               # required
    tenant_id: string                        # required
    name: string                             # required
    sku: string | null                       # required
    on_hand: number                          # required
    default_source: string | null            # required
    notes: string | null                     # required

class UpsertInventoryItemArgs:
    """Arguments for upserting an inventory item"""
    name: string                             # required, Item name (unique per tenant)
    sku: string | null = None                # optional, Optional SKU
    onHand: number                           # required, Quantity on hand (negative rejected by DB CHECK constraint)
    defaultSource: string | null = None      # optional, Optional default source
    notes: string | null = None              # optional, Optional notes

TenantId = primitive  # Tenant identifier from domain types

def rowToItem(
    row: InventoryRow,
) -> InventoryItem:
    """
    Transforms database row (snake_case) to domain model (camelCase). Performs type cast on tenant_id to TenantId.

    Postconditions:
      - Returns InventoryItem with fields mapped from row
      - tenant_id is cast to TenantId

    Side effects: none
    Idempotent: yes
    """
    ...

async def upsertInventoryItem(
    tenantId: TenantId,
    args: UpsertInventoryItemArgs,
) -> Promise<InventoryItem>:
    """
    Upsert by (tenant_id, name). Operator-driven inventory: re-running with a new on_hand count overwrites the previous reading. Negative on_hand is rejected by the CHECK constraint at insert time. Uses COALESCE to preserve existing optional fields when null is passed.

    Preconditions:
      - args.onHand must be non-negative (enforced by DB CHECK constraint)

    Postconditions:
      - Returns the inserted or updated InventoryItem
      - on_hand is always overwritten with args.onHand
      - sku, defaultSource, notes are updated only if non-null (COALESCE preserves existing values)

    Errors:
      - no_row_returned (Error): Database upsert returns no row
          message: upsert inventory item returned no row
      - negative_on_hand (DatabaseConstraintError): args.onHand is negative
          constraint: CHECK constraint on on_hand
      - database_error (DatabaseError): Database connection or query failure

    Side effects: Inserts or updates row in inventory_items table, Database write via withTenant context
    Idempotent: no
    """
    ...

async def getInventoryItemByName(
    tenantId: TenantId,
    name: string,
) -> Promise<InventoryItem | null>:
    """
    Case-insensitive lookup by name. Returns null when the operator has never told reeve about this item; the Scheduler treats null as 'unknown — assume needs pickup.'

    Postconditions:
      - Returns InventoryItem if a case-insensitive match is found
      - Returns null if no match is found
      - Only returns one item (LIMIT 1)

    Errors:
      - database_error (DatabaseError): Database connection or query failure

    Side effects: Database read via withTenant context
    Idempotent: yes
    """
    ...

async def getInventoryItemsByNames(
    tenantId: TenantId,
    names: readonly string[],
) -> Promise<readonly InventoryItem[]>:
    """
    Bulk lookup. Returns one row per matched name (case-insensitive); names that aren't on file are simply absent from the result. The caller does the diff to find 'needs pickup.'

    Postconditions:
      - Returns empty array if names is empty (early return)
      - Returns array of InventoryItems matching any of the names (case-insensitive)
      - Names without matches are absent from result

    Errors:
      - database_error (DatabaseError): Database connection or query failure (only if names.length > 0)

    Side effects: Database read via withTenant context (only if names.length > 0)
    Idempotent: yes
    """
    ...

async def listInventoryItems(
    tenantId: TenantId,
) -> Promise<readonly InventoryItem[]>:
    """
    List all inventory items for a tenant, ordered by name (case-insensitive ascending).

    Postconditions:
      - Returns all inventory items for the tenant
      - Results are ordered by lower(name) ASC

    Errors:
      - database_error (DatabaseError): Database connection or query failure

    Side effects: Database read via withTenant context
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['InventoryItem', 'InventoryRow', 'UpsertInventoryItemArgs', 'rowToItem', 'upsertInventoryItem', 'Error', 'DatabaseConstraintError', 'DatabaseError', 'getInventoryItemByName', 'getInventoryItemsByNames', 'listInventoryItems']
