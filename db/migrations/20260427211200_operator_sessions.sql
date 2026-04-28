-- migrate:up

-- Operator sessions. The session token itself is shown to the operator once
-- (as a signed cookie); only its hash is stored in the database. Comparison
-- on session validation hashes the presented token and looks up by hash.
-- This means a stolen DB dump cannot impersonate operators.
--
-- Sessions have both absolute expiry (90 days) and inactivity expiry
-- (30 days from last_seen_at). Revocation is by setting revoked_at.

CREATE TABLE operator_sessions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    operator_id     UUID NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- SHA-256 of the random session token. 32 bytes raw.
    token_hash      BYTEA NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ NOT NULL,
    last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at      TIMESTAMPTZ,
    revoked_reason  TEXT,
    created_ip      INET,
    user_agent      TEXT,
    UNIQUE (token_hash)
);

CREATE INDEX operator_sessions_operator_idx ON operator_sessions(operator_id);
CREATE INDEX operator_sessions_active_idx ON operator_sessions(token_hash)
    WHERE revoked_at IS NULL;

-- RLS: tenant_id on every row, standard policy.
ALTER TABLE operator_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON operator_sessions USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS operator_sessions;
