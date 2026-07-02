-- migrate:up

-- Software-factory Phase 5 (gap 7) — per-tenant module catalog / registry
-- scoping (docs/plans/06-software-factory-pipeline.md Phase 5; the same
-- unbuilt isolation boundary as the per-tenant shard topology, plan 03).
--
-- KEYSTONE (behavior-preserving): first-party contributions stay all-tenant.
-- ONLY plugin / factory-module contributions become per-tenant-gated: a
-- plugin's contributed capabilities apply to a tenant ONLY when that tenant
-- has an ENABLED row here. NO row ⇒ NOT enabled (fail-closed for plugins).
--
-- One row per (tenant, plugin). enabled=false is a first-class state (a tenant
-- that installed then disabled a module) distinct from "no row" (never
-- installed) — both resolve to "not applied", but the disabled row preserves
-- the install/consent audit trail.
--
-- Carries tenant_id + an RLS policy on the canonical FAIL-CLOSED helper
-- public.app_current_tenant_id() (RAISEs when tenant context is unset, so a
-- query that forgets withTenant(...) errors instead of silently seeing an
-- empty table — the 20260613102802_tickets_rls_fail_closed lesson). FORCE ROW
-- LEVEL SECURITY so the policy applies even to the table owner (reeve app
-- role) — this is what makes tenant B unable to read tenant A's enablement.

CREATE TABLE tenant_module_enablement (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id        UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

    -- The plugin/module manifest id ('namespace.name', e.g. 'acme.billing').
    -- Matches src/plugins/manifest.ts PLUGIN_ID_RE; stored as TEXT so the
    -- catalog is not coupled to a closed enum (modules are additive).
    plugin_id        TEXT NOT NULL
                     CHECK (length(plugin_id) BETWEEN 1 AND 200),

    -- Whether the module is currently active for this tenant. A false row is
    -- an installed-then-disabled module (audit preserved); a missing row is
    -- "never installed". Resolution treats both as NOT applied.
    enabled          BOOLEAN NOT NULL DEFAULT true,

    installed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- sha256 of the manifest at install time (tamper-evident record of WHAT
    -- was consented to). Nullable until the marketplace UI (Phase 5.3, a
    -- follow-up) computes and passes it; the enablement persistence + consent
    -- audit is enough for this slice.
    manifest_digest  TEXT,

    -- The append-only events row (events.id) recording the OWNER's consent to
    -- install/enable this module for this tenant. Written ATOMICALLY with this
    -- row (same withTenant transaction, via emitEventIn) so the fact and its
    -- audit evidence commit or roll back together. Soft reference (no hard FK)
    -- to avoid entangling the enablement lifecycle with the append-only chain.
    consent_event_id UUID,

    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- One authoritative row per (tenant, plugin). enableModule/disableModule
    -- upsert on this key.
    UNIQUE (tenant_id, plugin_id)
);

-- Enabled-module lookups are per-tenant ("which modules apply for THIS
-- tenant"); this index serves both the resolution hot path and the catalog UI.
CREATE INDEX tenant_module_enablement_tenant_enabled_idx
    ON tenant_module_enablement (tenant_id, enabled, plugin_id);

ALTER TABLE tenant_module_enablement ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_module_enablement FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_module_enablement_tenant_isolation ON tenant_module_enablement
    USING (tenant_id = public.app_current_tenant_id())
    WITH CHECK (tenant_id = public.app_current_tenant_id());

CREATE TRIGGER tenant_module_enablement_set_updated_at
    BEFORE UPDATE ON tenant_module_enablement
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE tenant_module_enablement IS
    'Per-tenant module catalog (factory plan Phase 5 / gap 7). One row per (tenant, plugin). A plugin contribution applies for a tenant ONLY when an enabled=true row exists here; first-party contributions are all-tenant and are NOT gated by this table. Owner consent is recorded atomically in consent_event_id (events.id).';

-- App-role grants. Tables created by a migration run as `reeve` are already
-- owned by (and fully accessible to) reeve; this explicit, least-privilege
-- grant makes the intent legible and keeps the table reachable even if a
-- migration is ever run by a different owner. Guarded so a fresh dev DB
-- without the role still applies the migration (mirrors factory_intake).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reeve') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_module_enablement TO reeve;
  END IF;
END
$$;

-- migrate:down

DROP TABLE IF EXISTS tenant_module_enablement;
