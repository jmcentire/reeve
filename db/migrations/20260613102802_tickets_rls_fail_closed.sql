-- migrate:up

-- Foundation-completeness: tickets RLS was fail-OPEN.
--
-- The tickets table already FORCEs RLS, but its policy used the raw
-- `current_setting('app.current_tenant_id', true)::uuid` form — the same
-- class of bug as the fsm_* hole (20260613075500_fsm_force_rls). It
-- passes the structural meta-guard (relrowsecurity + relforcerowsecurity +
-- a policy exists) but the EXPRESSION fails open: `current_setting(..,
-- true)` returns NULL when tenant context is unset, so the predicate
-- silently becomes `tenant_id = NULL` (matches no rows, raises nothing)
-- instead of RAISEing. A query that forgets withTenant(...) does not error
-- — it just sees an empty table, which masks the missing-context bug and
-- could combine with a future code path to leak.
--
-- Fix: recreate the policy on the canonical fail-CLOSED helper
-- `public.app_current_tenant_id()`, which RAISEs when context is missing,
-- with explicit USING (read) + WITH CHECK (write). Re-assert FORCE ROW
-- LEVEL SECURITY (idempotent — already set, but keeps this migration
-- self-contained and matches the well-formed business-table shape used by
-- customers / actions / fsm_*).

ALTER TABLE tickets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tickets_tenant_isolation ON tickets;
CREATE POLICY tickets_tenant_isolation ON tickets
  USING (tenant_id = public.app_current_tenant_id())
  WITH CHECK (tenant_id = public.app_current_tenant_id());

-- migrate:down

DROP POLICY IF EXISTS tickets_tenant_isolation ON tickets;
CREATE POLICY tickets_tenant_isolation ON tickets
  USING (tenant_id = (current_setting('app.current_tenant_id', true))::uuid)
  WITH CHECK (tenant_id = (current_setting('app.current_tenant_id', true))::uuid);
