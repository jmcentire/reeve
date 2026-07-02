-- migrate:up

-- Software-factory Phase 3 — ephemeral DEMO substrate, DEFAULT shared-demo-tenant
-- path (docs/plans/06-software-factory-pipeline.md, Phase 3).
--
-- One row per demo a submission owner requested. A demo is a FRESH, DISPOSABLE
-- demo tenant on the shared demo instance, with the submission's module enabled
-- for THAT tenant only (gap-7 per-tenant enablement), seeded with a small
-- deterministic corpus, behind a signed expiring link. Because the core is
-- shard-agnostic and modules are additive-only + per-tenant-enable, the demo
-- cannot affect other tenants or core, and the tenant is disposable (reaped on
-- TTL). This is what makes the shared-demo-tenant path SAFE.
--
-- tenant_id      = the OWNER tenant that REQUESTED the demo (RLS is scoped to
--                  the owner, so an owner sees only their own demos).
-- demo_tenant_ref = the DISPOSABLE demo tenant's id (a soft ref, no FK: the
--                  factory_demos row must OUTLIVE demo-tenant disposal so the
--                  audit trail survives — same pattern as consent_event_id in
--                  tenant_module_enablement).
--
-- Carries tenant_id + an RLS policy on the canonical FAIL-CLOSED helper
-- public.app_current_tenant_id() (RAISEs when tenant context is unset, so a
-- query that forgets withTenant(...) errors instead of silently seeing an empty
-- table — the 20260613102802_tickets_rls_fail_closed lesson). FORCE ROW LEVEL
-- SECURITY so the policy applies even to the table owner (the reeve app role) —
-- this is what makes a demo tenant / another owner unable to read this row.

CREATE TABLE factory_demos (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

    -- The submission this demo previews. One demo per (owner, submission) — the
    -- durable idempotency anchor (provisionDemo re-fires never double-provision).
    submission_id    UUID NOT NULL
                     REFERENCES factory_submissions(id) ON DELETE CASCADE,

    -- The plugin/module ('namespace.name') enabled for the demo tenant. Stored
    -- so teardown knows which module to DISABLE for the disposable tenant.
    plugin_id        TEXT NOT NULL
                     CHECK (length(plugin_id) BETWEEN 1 AND 200),

    -- Which substrate backs this demo. DEFAULT + only-built path is the shared
    -- demo tenant; isolated_machine (Fly Machine + Neon branch) is reserved for
    -- the manifest-driven ESCALATE path (infra-gated, not built in this slice).
    demo_kind        TEXT NOT NULL DEFAULT 'shared_tenant'
                     CHECK (demo_kind IN ('shared_tenant', 'isolated_machine')),

    -- The disposable demo tenant's id (shared_tenant path). Soft ref (no FK) so
    -- this audit row survives the demo tenant's disposal. NULL only on the
    -- reserved isolated_machine path before a machine is provisioned.
    demo_tenant_ref  UUID,

    -- The token-free base URL of the demo (NEVER carries the raw token — the
    -- secret lives only in the one-time URL provisionDemo returns).
    url              TEXT,

    -- sha256 of the signed magic-link token (32 bytes). We store the HASH ONLY;
    -- the raw token is shown once (in the returned URL) and never persisted.
    token_hash       BYTEA,

    -- Signed-link expiry. The reaper guarantees teardown past this even if the
    -- user never returns; verifyDemoToken rejects a token after it.
    expires_at       TIMESTAMPTZ NOT NULL,

    -- Lifecycle. provisioning → active (live, clickable) → torn_down (reaped or
    -- explicitly disposed); failed is a terminal error state.
    status           TEXT NOT NULL DEFAULT 'provisioning'
                     CHECK (status IN ('provisioning', 'active', 'torn_down', 'failed')),

    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- One authoritative demo per (owner, submission). provisionDemo upserts /
    -- short-circuits on this key so a re-fire returns the SAME demo.
    UNIQUE (tenant_id, submission_id)
);

-- Reaper hot path: find this owner's expired, still-active demos.
CREATE INDEX factory_demos_tenant_status_expiry_idx
    ON factory_demos (tenant_id, status, expires_at);

-- Signed-link resolution: verifyDemoToken looks a demo up by its token hash
-- (inside the owner's RLS context).
CREATE INDEX factory_demos_token_hash_idx
    ON factory_demos (token_hash);

ALTER TABLE factory_demos ENABLE ROW LEVEL SECURITY;
ALTER TABLE factory_demos FORCE ROW LEVEL SECURITY;
CREATE POLICY factory_demos_tenant_isolation ON factory_demos
    USING (tenant_id = public.app_current_tenant_id())
    WITH CHECK (tenant_id = public.app_current_tenant_id());

CREATE TRIGGER factory_demos_set_updated_at
    BEFORE UPDATE ON factory_demos
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE factory_demos IS
    'Software-factory Phase 3 demo substrate (shared-demo-tenant path). One row per (owner tenant, submission) demo: tenant_id is the OWNER, demo_tenant_ref is the disposable demo tenant. token_hash stored (hash-only). Reaped on TTL. RLS-forced so a demo/other tenant cannot read it.';

-- App-role grants. Tables created by a migration run as `reeve` are already
-- owned by (and fully accessible to) reeve; this explicit, least-privilege
-- grant makes the intent legible and keeps the table reachable even if a
-- migration is ever run by a different owner. Guarded so a fresh dev DB without
-- the role still applies the migration (mirrors factory_intake).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reeve') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON factory_demos TO reeve;
  END IF;
END
$$;

-- migrate:down

DROP TABLE IF EXISTS factory_demos;
