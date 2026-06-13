-- migrate:up

-- SaaS provisioning core: three SEPARATE lifecycle state machines on the
-- tenants table, alongside the existing coarse `status` enum
-- (pending|active|suspended|archived). NOT one overloaded enum — each column
-- answers an orthogonal question and has its own audited transition graph
-- (enforced in src/domain/tenant-lifecycle.ts + persistence/tenant-lifecycle.ts):
--
--   provisioning_state — is the tenant's external machinery wired?
--   billing_state      — is the tenant in good financial standing? (STUB:
--                        a settable column the real Stripe webhook slice drives)
--   security_state     — are the tenant's credentials healthy?
--
-- Defaults are chosen so EXISTING rows stay valid WITHOUT a backfill UPDATE.
-- (A backfill UPDATE on tenants would fail under the application-role RLS:
-- tenants requires app.current_tenant_id be set, and DDL migrations run
-- without tenant context — the documented constraint other tenants-column
-- migrations follow, e.g. 20260505040000_tenants_public_contact_canonical.)
--
--   - provisioning_state DEFAULT 'ready': every EXISTING tenant row is an
--     operating design partner that was already sending/receiving, so 'ready'
--     preserves their effective external authority. A genuinely NEW tenant is
--     born 'unprovisioned' — createTenant() sets that explicitly; the test
--     fixture (which wants ready+active tenants) passes 'ready' explicitly.
--     The default only governs the ADD COLUMN backfill of pre-existing rows.
--   - billing_state DEFAULT 'active': existing tenants AND new createTestTenant
--     tenants keep external authority under effective_external_authority. STUB:
--     the real Stripe webhook slice sets the true value; until then 'active'
--     preserves current behavior (there was no billing gate before this slice).
--   - security_state DEFAULT 'healthy': no security incidents on existing rows;
--     keys_missing/suspended are set explicitly later.
--
-- The tenants table is RLS-protected by `id = public.app_current_tenant_id()`
-- (NOT a tenant_id column), so adding columns here does not introduce a new
-- tenant_id-bearing table and does not trip the rls-meta-guard.

ALTER TABLE public.tenants
  ADD COLUMN provisioning_state text NOT NULL DEFAULT 'ready',
  ADD COLUMN billing_state text NOT NULL DEFAULT 'active',
  ADD COLUMN security_state text NOT NULL DEFAULT 'healthy';

ALTER TABLE public.tenants
  ADD CONSTRAINT tenants_provisioning_state_check
    CHECK (provisioning_state = ANY (ARRAY['unprovisioned', 'provisioning', 'ready', 'failed'])),
  ADD CONSTRAINT tenants_billing_state_check
    CHECK (billing_state = ANY (ARRAY['none', 'trialing', 'active', 'past_due', 'canceled'])),
  ADD CONSTRAINT tenants_security_state_check
    CHECK (security_state = ANY (ARRAY['healthy', 'keys_missing', 'suspended']));

COMMENT ON COLUMN public.tenants.provisioning_state IS
  'SaaS provisioning core: is the tenant machinery wired? unprovisioned|provisioning|ready|failed. Transition graph + authority in src/domain/tenant-lifecycle.ts.';
COMMENT ON COLUMN public.tenants.billing_state IS
  'SaaS provisioning core (STUB): financial standing. none|trialing|active|past_due|canceled. Set by the real Stripe webhook slice; mirrors Stripe subscription statuses.';
COMMENT ON COLUMN public.tenants.security_state IS
  'SaaS provisioning core: credential health. healthy|keys_missing|suspended.';

-- migrate:down

ALTER TABLE public.tenants
  DROP CONSTRAINT IF EXISTS tenants_provisioning_state_check,
  DROP CONSTRAINT IF EXISTS tenants_billing_state_check,
  DROP CONSTRAINT IF EXISTS tenants_security_state_check;

ALTER TABLE public.tenants
  DROP COLUMN IF EXISTS provisioning_state,
  DROP COLUMN IF EXISTS billing_state,
  DROP COLUMN IF EXISTS security_state;
