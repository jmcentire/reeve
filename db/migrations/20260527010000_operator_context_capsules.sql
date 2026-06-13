-- migrate:up

CREATE TABLE operator_context_capsules (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id               UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    owner_operator_id       UUID NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
    data_scope              TEXT NOT NULL CHECK (data_scope IN (
                                'public_business_profile',
                                'customer_profile',
                                'customer_messages',
                                'team_operations',
                                'financial_summary',
                                'financial_records',
                                'policy_state',
                                'admin_controls'
                              )),
    origin_hat              TEXT NOT NULL CHECK (origin_hat IN ('operations', 'finance', 'admin')),
    allowed_recipient_hats  TEXT[] NOT NULL DEFAULT '{}',
    redaction_policy        TEXT NOT NULL CHECK (redaction_policy IN (
                                'none',
                                'summary',
                                'status_only',
                                'counts_only'
                              )),
    content                 JSONB NOT NULL DEFAULT '{}'::jsonb,
    source_refs             JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by_action_id    UUID REFERENCES actions(id) ON DELETE SET NULL,
    expires_at              TIMESTAMPTZ NOT NULL,
    reauth_after            TIMESTAMPTZ NOT NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT operator_context_capsules_expiry_check CHECK (expires_at > created_at),
    CONSTRAINT operator_context_capsules_reauth_check CHECK (reauth_after <= expires_at)
);

CREATE INDEX operator_context_capsules_active_idx
    ON operator_context_capsules (tenant_id, owner_operator_id, expires_at DESC);

CREATE INDEX operator_context_capsules_scope_idx
    ON operator_context_capsules (tenant_id, data_scope, expires_at DESC);

ALTER TABLE operator_context_capsules ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_context_capsules FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON operator_context_capsules
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS operator_context_capsules;
