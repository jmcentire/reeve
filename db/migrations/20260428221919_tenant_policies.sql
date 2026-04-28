-- migrate:up

-- Tenant policies. Conversational config: the operator says "stop
-- booking Sundays" → the operator agent proposes a set_tenant_policy
-- action → operator approves in the review queue → the outbound
-- shipper applies the policy → the hypervisor consults active policies
-- on every subsequent agent action.
--
-- Each (tenant_id, key) has at most one row. Re-applying the same key
-- updates the value in place; "deleting" a policy is a value of
-- {enabled: false} or whatever the key's deactivation shape is.
--
-- value JSONB lets a key carry whatever shape it needs (boolean for
-- "no_sundays", a string array for "blocked_emails", an object for
-- "business_hours", etc.). Each known key declares its own schema.
-- Unknown keys are accepted at write time so we don't reject a future
-- agent that learns a new policy before this code is updated.

CREATE TABLE tenant_policies (
    tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    key         TEXT NOT NULL,
    value       JSONB NOT NULL,
    -- The action that produced the current value, for audit and
    -- "who set this" surfacing in the operator UI.
    set_by_action_id UUID REFERENCES actions(id) ON DELETE SET NULL,
    set_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    notes       TEXT,
    PRIMARY KEY (tenant_id, key)
);

CREATE INDEX tenant_policies_tenant_idx ON tenant_policies (tenant_id);

ALTER TABLE tenant_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_policies
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS tenant_policies;
