-- migrate:up

-- GAP-F-004: cross-tenant leak on fsm_* tables.
--
-- fsm_connections, fsm_customers and fsm_jobs were created with
-- ENABLE ROW LEVEL SECURITY but NOT FORCE (20260506172348_fsm_correlation),
-- and their policies used the raw `current_setting('app.current_tenant_id',
-- true)::uuid` form. Two problems compound into a live cross-tenant hole:
--
--   1. No FORCE: the runtime role (`reeve`) owns these tables in the dev/
--      test stub, and a table owner is exempt from RLS unless FORCE is set.
--      So RLS was bypassed entirely — cross-tenant READ and WRITE both
--      worked.
--   2. Fail-OPEN policy expression: `current_setting(..., true)` returns
--      NULL when context is unset, so the predicate silently evaluated to
--      `tenant_id = NULL` (no rows) instead of raising. The canonical
--      `public.app_current_tenant_id()` fails CLOSED — it RAISEs when
--      context is missing, matching every other business table.
--
-- Fix: FORCE RLS on all three tables and recreate each policy to use the
-- fail-closed function with explicit USING (read) + WITH CHECK (write).
-- This matches the well-formed business-table shape (e.g. business_analyses,
-- customers, actions). The explicit WITH CHECK makes the write-side
-- protection unambiguous; Postgres would default WITH CHECK to USING, but
-- spelling it out documents that INSERT/UPDATE of foreign-tenant rows is
-- rejected, not just SELECT.

ALTER TABLE fsm_connections FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fsm_connections_tenant_isolation ON fsm_connections;
CREATE POLICY fsm_connections_tenant_isolation ON fsm_connections
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

ALTER TABLE fsm_customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fsm_customers_tenant_isolation ON fsm_customers;
CREATE POLICY fsm_customers_tenant_isolation ON fsm_customers
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

ALTER TABLE fsm_jobs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fsm_jobs_tenant_isolation ON fsm_jobs;
CREATE POLICY fsm_jobs_tenant_isolation ON fsm_jobs
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

-- migrate:down

ALTER TABLE fsm_jobs NO FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fsm_jobs_tenant_isolation ON fsm_jobs;
CREATE POLICY fsm_jobs_tenant_isolation ON fsm_jobs
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

ALTER TABLE fsm_customers NO FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fsm_customers_tenant_isolation ON fsm_customers;
CREATE POLICY fsm_customers_tenant_isolation ON fsm_customers
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

ALTER TABLE fsm_connections NO FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fsm_connections_tenant_isolation ON fsm_connections;
CREATE POLICY fsm_connections_tenant_isolation ON fsm_connections
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);
