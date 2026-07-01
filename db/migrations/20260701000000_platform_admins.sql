-- migrate:up

-- DeepSec SEQ1 (CRITICAL): platform-admin privilege escalation.
--
-- The /admin super-admin gate previously admitted any authenticated
-- operator whose stored email string-matched REEVE_PLATFORM_ADMIN_EMAILS
-- (src/web/admin/platform-admin.ts). Combined with self-serve
-- POST /saas/signup minting an owner session for an attacker-asserted
-- email, that allowed escalation to super-admin over ALL tenants.
--
-- Platform-admin authority is now a SERVER-PROVISIONED fact: a row here,
-- keyed to a verified operator id, granted out-of-band via
-- ops/scripts/grant-platform-admin.ts. It is never inferred from a request
-- or a self-asserted email. The gate checks membership in this table; an
-- empty table denies ALL /admin access (fail-closed).
--
-- No tenant_id: platform admins act ACROSS tenants, so this is a
-- platform-level table (like operator_sessions / magic_links) outside the
-- per-tenant RLS regime. ON DELETE CASCADE so archiving the underlying
-- operator removes the grant.

CREATE TABLE platform_admins (
    operator_id  UUID PRIMARY KEY REFERENCES operators(id) ON DELETE CASCADE,
    granted_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    granted_by   TEXT,
    note         TEXT
);

COMMENT ON TABLE platform_admins IS
    'Operators with platform super-admin authority. Provisioned out-of-band (ops/scripts/grant-platform-admin.ts), never from a request or a self-asserted email. The /admin gate checks membership here. No tenant_id: platform-level, outside the per-tenant RLS regime.';

-- The /admin gate reads this through the BYPASSRLS auth pool (reeve_auth).
-- REEVE_AUTH_TABLE_GRANTS also lists this SELECT (so applyReeveAuthGrants
-- keeps it); granting here too means a production deploy that runs this
-- migration does not additionally need to re-run the role bootstrap before
-- the gate works. Guarded so a fresh dev DB without the role still applies.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reeve_auth') THEN
    GRANT SELECT ON platform_admins TO reeve_auth;
  END IF;
END
$$;

-- migrate:down

DROP TABLE platform_admins;
