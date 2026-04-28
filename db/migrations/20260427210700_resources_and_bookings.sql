-- migrate:up

-- Resources are who/what is being scheduled. For a one-truck plumber the
-- only resource is the plumber themselves. For a salon, each stylist's
-- chair is a resource. For a mobile groomer, the van is a resource. The
-- multi-resource scheduling shape (Sarah's three stylists, Maria's van,
-- James's seven tutors per role-and-scenarios.md) is supported from
-- day one because the EXCLUDE constraint on bookings keys off resource_id.

CREATE TABLE resources (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- If this resource IS an operator (e.g., the stylist herself), link them.
    -- Resources can also be vehicles or assets that aren't humans.
    operator_id     UUID REFERENCES operators(id) ON DELETE SET NULL,
    kind            TEXT NOT NULL DEFAULT 'person'
                    CHECK (kind IN ('person', 'vehicle', 'asset', 'other')),
    -- Optional: override tenant timezone (a remote tutor in another zone, etc.)
    timezone        TEXT,
    status          TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'archived')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX resources_tenant_idx ON resources(tenant_id);
CREATE INDEX resources_operator_idx ON resources(operator_id) WHERE operator_id IS NOT NULL;
CREATE TRIGGER resources_set_updated_at BEFORE UPDATE ON resources
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE resources ENABLE ROW LEVEL SECURITY;
ALTER TABLE resources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON resources USING (tenant_id = app_current_tenant_id());

-- Bookings: the canonical scheduled-event record. Time-slot exclusion
-- constraint enforces that no two SCHEDULED bookings for the same resource
-- in the same tenant overlap. Cancelled and completed bookings don't
-- participate in the exclusion (a completed booking historically occupied
-- a slot that's now free again for re-booking).

CREATE TABLE bookings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    customer_id     UUID NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
    resource_id     UUID NOT NULL REFERENCES resources(id) ON DELETE RESTRICT,
    service_id      UUID REFERENCES services(id) ON DELETE SET NULL,
    scheduled_range TSTZRANGE NOT NULL,
    status          TEXT NOT NULL DEFAULT 'scheduled'
                    CHECK (status IN ('scheduled', 'completed', 'cancelled', 'no_show')),
    notes           TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- The structural invariant: no two scheduled bookings for the same
    -- (tenant, resource) overlap. Database refuses the second concurrent
    -- insert. Verified by tests/integration/persistence/exclusion-constraint.test.ts.
    EXCLUDE USING gist (
        tenant_id WITH =,
        resource_id WITH =,
        scheduled_range WITH &&
    ) WHERE (status = 'scheduled')
);

CREATE INDEX bookings_tenant_resource_idx ON bookings(tenant_id, resource_id);
CREATE INDEX bookings_customer_idx ON bookings(customer_id);
CREATE INDEX bookings_scheduled_range_idx ON bookings USING gist (scheduled_range);
CREATE INDEX bookings_status_idx ON bookings(tenant_id, status);

CREATE TRIGGER bookings_set_updated_at BEFORE UPDATE ON bookings
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE bookings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bookings USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS bookings;
DROP TABLE IF EXISTS resources;
