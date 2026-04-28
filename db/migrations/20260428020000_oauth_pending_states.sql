-- migrate:up

-- Short-lived state tokens for OAuth flows. Issued before redirecting the
-- operator to the vendor's consent URL; redeemed atomically on callback.
-- Single-use, 5-minute default expiry. CSRF protection.
--
-- Stores only the SHA-256 hash of the state token; the token itself is
-- shown to the vendor's auth URL once and discarded.

CREATE TABLE oauth_pending_states (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    operator_id     UUID NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
    vendor          TEXT NOT NULL,                   -- 'google', 'intuit', etc.
    state_hash      BYTEA NOT NULL,
    redirect_uri    TEXT NOT NULL,                   -- captured at issuance for verification
    expires_at      TIMESTAMPTZ NOT NULL,
    redeemed_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (state_hash)
);

CREATE INDEX oauth_pending_states_unredeemed_idx ON oauth_pending_states(state_hash)
    WHERE redeemed_at IS NULL;
CREATE INDEX oauth_pending_states_operator_idx ON oauth_pending_states(operator_id, created_at DESC);

ALTER TABLE oauth_pending_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_pending_states FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON oauth_pending_states USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS oauth_pending_states;
