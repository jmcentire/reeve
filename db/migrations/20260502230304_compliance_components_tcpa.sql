-- migrate:up

-- Compliance components are activated per-tenant. The framework
-- (src/compliance/registry.ts) lists components a tenant could
-- enable; this table records which are active, blocked-on-operator,
-- or suspended for a given tenant.
--
-- The component_id is the registry key (e.g. 'tcpa', 'hipaa',
-- 'state_contractor_licensing') rather than a foreign key, because
-- components live in code; database-side enumeration would lock the
-- shape into migrations.
CREATE TABLE tenant_compliance_components (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    component_id    TEXT NOT NULL,
    state           TEXT NOT NULL DEFAULT 'inactive'
                    CHECK (state IN (
                        'inactive',
                        'pending_operator_action',
                        'active',
                        'suspended',
                        'deprecated'
                    )),
    -- Operator-side config the component declared as required (e.g.
    -- HIPAA: BAA signed; state_licensing: license number); shape
    -- depends on the component, so JSONB.
    operator_config JSONB NOT NULL DEFAULT '{}'::jsonb,
    activated_at    TIMESTAMPTZ,
    suspended_at    TIMESTAMPTZ,
    notes           TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, component_id)
);

CREATE INDEX tenant_compliance_components_tenant_idx
    ON tenant_compliance_components(tenant_id);
CREATE INDEX tenant_compliance_components_active_idx
    ON tenant_compliance_components(tenant_id) WHERE state = 'active';

CREATE TRIGGER tenant_compliance_components_set_updated_at
    BEFORE UPDATE ON tenant_compliance_components
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE tenant_compliance_components ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_compliance_components FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_compliance_components
    USING (tenant_id = app_current_tenant_id());

-- TCPA-specific columns on customer_phones. Consent state is the
-- per-phone record of whether the customer has agreed to receive
-- non-transactional (marketing) SMS from the tenant. Transactional
-- replies (booking confirmations, agent-drafted responses to a
-- customer-initiated thread) carry implied consent and don't require
-- this state to be 'granted' — but the agent should still respect
-- 'revoked' for any outbound, transactional or not.
--
-- Default is 'unknown' for existing rows: we don't know whether the
-- customer has consented or revoked, so the consent gate (when TCPA
-- is active for the tenant) treats marketing sends as needing an
-- explicit grant before going out.
ALTER TABLE customer_phones
    ADD COLUMN consent_state TEXT NOT NULL DEFAULT 'unknown'
        CHECK (consent_state IN ('granted', 'revoked', 'unknown'));

ALTER TABLE customer_phones
    ADD COLUMN consent_recorded_at TIMESTAMPTZ;

-- Source string indicates how consent was captured: 'inbound_message'
-- (customer initiated the thread — implied), 'explicit_optin' (sent
-- a YES keyword or filled an opt-in form), 'stop_keyword' (revoked
-- by texting STOP/UNSUBSCRIBE), 'operator_recorded' (operator typed
-- it in directly). Free-form so future sources don't require
-- migrations.
ALTER TABLE customer_phones
    ADD COLUMN consent_source TEXT;

COMMENT ON COLUMN customer_phones.consent_state IS
    'TCPA consent state. granted/revoked/unknown. unknown = no record.';

-- migrate:down

ALTER TABLE customer_phones DROP COLUMN IF EXISTS consent_source;
ALTER TABLE customer_phones DROP COLUMN IF EXISTS consent_recorded_at;
ALTER TABLE customer_phones DROP COLUMN IF EXISTS consent_state;

DROP TABLE IF EXISTS tenant_compliance_components;
