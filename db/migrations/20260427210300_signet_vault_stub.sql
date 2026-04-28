-- migrate:up

-- The Signet vault stub stores per-tenant credentials encrypted with an
-- env-derived key. v0 only. v0.1 swaps to real Signet (out-of-process,
-- separately attested). The interface in src/signet/interface.ts is the
-- same in both implementations; only src/signet/stub.ts vs client.ts differ.
--
-- Threat model documented in docs/tech-stack.md. Acceptable for the
-- design-partner phase only.

CREATE TABLE signet_vault_stub (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    vendor          TEXT NOT NULL,                    -- 'plivo', 'twilio', 'google', 'stripe', 'quickbooks', etc.
    credential_key  TEXT NOT NULL,                    -- 'oauth_access_token', 'oauth_refresh_token', 'api_key', etc.
    ciphertext      BYTEA NOT NULL,                   -- AES-256-GCM ciphertext of credential value
    iv              BYTEA NOT NULL,                   -- 12-byte IV for AES-GCM
    auth_tag        BYTEA NOT NULL,                   -- 16-byte auth tag for AES-GCM
    expires_at      TIMESTAMPTZ,                      -- for OAuth access tokens
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, vendor, credential_key)
);

CREATE INDEX signet_vault_stub_tenant_vendor_idx
    ON signet_vault_stub(tenant_id, vendor);

CREATE TRIGGER signet_vault_stub_set_updated_at BEFORE UPDATE ON signet_vault_stub
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE signet_vault_stub ENABLE ROW LEVEL SECURITY;
ALTER TABLE signet_vault_stub FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON signet_vault_stub
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS signet_vault_stub;
