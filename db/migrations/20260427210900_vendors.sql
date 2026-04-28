-- migrate:up

-- Vendors are external entities the business buys from (parts suppliers,
-- subcontractors, software vendors). Used in pricing-model inference and
-- cost tracking. Schema is intentionally minimal in v0; richer fields
-- land as later sprints surface specific needs.

CREATE TABLE vendors (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name                TEXT NOT NULL,
    notes               TEXT,
    contact_phone_e164  TEXT,
    contact_email       CITEXT,
    status              TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active', 'archived')),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX vendors_tenant_idx ON vendors(tenant_id);
CREATE TRIGGER vendors_set_updated_at BEFORE UPDATE ON vendors
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE vendors ENABLE ROW LEVEL SECURITY;
ALTER TABLE vendors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON vendors USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS vendors;
