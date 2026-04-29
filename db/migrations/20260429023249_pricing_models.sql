-- migrate:up

-- Active pricing model, per tenant, per currency. Versioned: a new
-- approved proposal CLOSEs the current version (sets valid_until)
-- and INSERTs a new one. We do not UPDATE entries on an active
-- version — the operator changes pricing by approving a new
-- proposal action, which lands here as a new version.
--
-- We model currency explicitly even though most v0 tenants will be
-- USD-only, so future multi-currency operators don't need a schema
-- change. The partial unique index enforces "at most one active row
-- per (tenant, currency)."

CREATE TABLE pricing_models (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id),
    currency CHAR(3) NOT NULL,
    -- Array of PricingEntry shapes (see src/domain/pricing.ts).
    entries JSONB NOT NULL,
    -- Model-level notes the agent surfaced and the operator kept.
    notes TEXT,
    -- The action this version was activated from. NULL if a future
    -- migration backfills models; for v0 every active version has a
    -- source action.
    source_action_id UUID REFERENCES actions(id),
    valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_until TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT pricing_models_currency_shape CHECK (currency ~ '^[A-Z]{3}$'),
    CONSTRAINT pricing_models_validity_order CHECK (
        valid_until IS NULL OR valid_until > valid_from
    )
);

CREATE INDEX pricing_models_tenant_idx ON pricing_models (tenant_id);

-- Exactly one currently-valid version per (tenant, currency).
CREATE UNIQUE INDEX pricing_models_active_uq
    ON pricing_models (tenant_id, currency)
    WHERE valid_until IS NULL;

-- For audit-trail joins back to the action that produced a version.
CREATE INDEX pricing_models_source_action_idx
    ON pricing_models (source_action_id)
    WHERE source_action_id IS NOT NULL;

ALTER TABLE pricing_models ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_models FORCE ROW LEVEL SECURITY;
CREATE POLICY pricing_models_tenant_isolation ON pricing_models
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS pricing_models;
