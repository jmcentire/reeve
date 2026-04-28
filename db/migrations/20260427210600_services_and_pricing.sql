-- migrate:up

-- Services are the things an operator sells. Pricing rules are conditional
-- adjustments that apply to a service's base price (emergency-hours markup,
-- senior discount, trip-fee minimum). The agent learns rules from operator
-- behavior; the schema is permissive enough to express the variety without
-- per-rule schema changes.

CREATE TABLE services (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name                TEXT NOT NULL,
    description         TEXT,
    -- USD only in v0; multicurrency is v2 (see compliance components for jurisdictions).
    default_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (default_price_cents >= 0),
    duration_minutes    INTEGER CHECK (duration_minutes IS NULL OR duration_minutes > 0),
    status              TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active', 'archived')),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX services_tenant_idx ON services(tenant_id);
CREATE TRIGGER services_set_updated_at BEFORE UPDATE ON services
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Pricing rules: predicate decides applicability; adjustment modifies the price.
-- Stored as JSONB so the agent can compose new rule shapes without schema changes.
-- Examples:
--   predicate = {"type": "time_of_day", "after": "18:00"}
--   adjustment = {"type": "percent_markup", "value": 50}
--
--   predicate = {"type": "always"}
--   adjustment = {"type": "flat_minimum_cents", "value": 15000}
CREATE TABLE service_pricing_rules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    service_id      UUID REFERENCES services(id) ON DELETE CASCADE,    -- NULL = applies to all services
    name            TEXT NOT NULL,                                       -- "emergency_hours", "trip_fee_minimum"
    predicate       JSONB NOT NULL,
    adjustment      JSONB NOT NULL,
    priority        INTEGER NOT NULL DEFAULT 100,                        -- lower runs first
    status          TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'archived')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX service_pricing_rules_tenant_idx ON service_pricing_rules(tenant_id);
CREATE TRIGGER service_pricing_rules_set_updated_at BEFORE UPDATE ON service_pricing_rules
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE services ENABLE ROW LEVEL SECURITY;
ALTER TABLE services FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON services USING (tenant_id = app_current_tenant_id());

ALTER TABLE service_pricing_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE service_pricing_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON service_pricing_rules USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS service_pricing_rules;
DROP TABLE IF EXISTS services;
