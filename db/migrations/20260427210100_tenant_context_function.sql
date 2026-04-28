-- migrate:up

-- The tenant-context function is the single source of truth for the current
-- tenant in any database session. RLS policies on every business table call
-- this function. If the application has not set app.current_tenant_id, the
-- function raises a clear error rather than returning a falsy value (which
-- would silently filter all rows out and produce confusing empty results).
--
-- This is the canonical "tenant context required" error that integration
-- tests assert against.

CREATE OR REPLACE FUNCTION app_current_tenant_id() RETURNS UUID AS $$
DECLARE
    v TEXT := current_setting('app.current_tenant_id', TRUE);
BEGIN
    IF v IS NULL OR v = '' THEN
        RAISE EXCEPTION 'tenant context required (app.current_tenant_id is not set)'
            USING ERRCODE = 'P0001';
    END IF;
    RETURN v::UUID;
END;
$$ LANGUAGE plpgsql STABLE;

COMMENT ON FUNCTION app_current_tenant_id() IS
    'Returns the tenant_id from the current session. Raises if not set. Used by RLS policies.';

-- migrate:down

DROP FUNCTION IF EXISTS app_current_tenant_id();
