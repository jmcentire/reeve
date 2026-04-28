-- migrate:up

-- Magic links are pre-auth artifacts. The token is generated server-side,
-- emailed to the operator's address, and shown to the user once. Only the
-- token hash is stored. Single-use enforced by atomic UPDATE on redemption
-- (UPDATE ... WHERE redeemed_at IS NULL RETURNING ...).
--
-- magic_links has no tenant_id and no RLS because it operates pre-tenant
-- (signup) or cross-tenant (login lookup). Access is restricted to the
-- privileged auth code path which uses a separate connection pool with
-- BYPASSRLS. The application role does not query this table directly.
--
-- PII (email) is retained per GDPR/CCPA retention rules; deletion requests
-- redact email and pending_signup_payload but preserve the audit row in
-- auth_events.

CREATE TABLE magic_links (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email           CITEXT NOT NULL,
    -- SHA-256 of the random token. 32 bytes raw.
    token_hash      BYTEA NOT NULL,
    purpose         TEXT NOT NULL CHECK (purpose IN ('signup', 'login')),
    -- For signup: the JSONB payload describing the tenant/operator to be
    -- created. NULL for login. For deletion-by-redaction this becomes
    -- the empty object.
    pending_signup_payload JSONB,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ NOT NULL,
    redeemed_at     TIMESTAMPTZ,
    created_ip      INET,
    redeemed_ip     INET,
    UNIQUE (token_hash)
);

CREATE INDEX magic_links_email_idx ON magic_links(email, created_at DESC);
CREATE INDEX magic_links_unredeemed_idx ON magic_links(token_hash)
    WHERE redeemed_at IS NULL;
CREATE INDEX magic_links_expires_idx ON magic_links(expires_at)
    WHERE redeemed_at IS NULL;

-- migrate:down

DROP TABLE IF EXISTS magic_links;
