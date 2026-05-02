-- migrate:up

-- Bookings carry an optional supplies list — strings naming the parts,
-- materials, or items the worker needs at the appointment. The Scheduler
-- agent reads this when proposing a pickup run; the operator can edit
-- it in the review queue. Empty list (NULL) means "no supplies required
-- or unknown."
ALTER TABLE bookings
    ADD COLUMN supplies TEXT[];

COMMENT ON COLUMN bookings.supplies IS
    'Items needed at the appointment (parts, materials). Read by Scheduler agent to plan pickup runs.';

-- Inventory items: per-tenant catalog of what is on hand at the
-- warehouse / shop. The Scheduler consults this before proposing a
-- Home Depot run; if all required supplies are on hand, no pickup
-- stop is needed. The model is intentionally simple — a name, an
-- on-hand count, an optional sku — because v0.5's scheduler agent
-- only needs "do we have it?" not full inventory accounting.
CREATE TABLE inventory_items (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    sku             TEXT,
    on_hand         INTEGER NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
    -- Optional upstream supplier hint — "Home Depot", "the warehouse",
    -- "Ferguson". Used for shopping-list grouping; not enforced.
    default_source  TEXT,
    notes           TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- Items are matched by name (case-insensitive) within a tenant.
    -- An operator may also key by sku when they have one.
    UNIQUE (tenant_id, name)
);

CREATE INDEX inventory_items_tenant_idx ON inventory_items(tenant_id);
CREATE INDEX inventory_items_tenant_name_lower_idx
    ON inventory_items(tenant_id, lower(name));
CREATE TRIGGER inventory_items_set_updated_at BEFORE UPDATE ON inventory_items
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE inventory_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON inventory_items
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS inventory_items;

ALTER TABLE bookings DROP COLUMN IF EXISTS supplies;
