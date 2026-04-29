-- migrate:up

-- The Sprint 7e migration created pricing_models without explicit
-- ON DELETE clauses on either FK. That left two real problems:
--
--   1. tenant_id FK with default NO ACTION blocks tenant deletion when
--      a tenant has any pricing_models row. The integration-test
--      cleanup deletes tenants between tests; this caused rows to
--      leak across runs and eventually pushed the outbound shipper's
--      LIMIT 200 backlog past our test action.
--
--   2. source_action_id FK with default NO ACTION blocks deletion of
--      historical actions even after they're audit-immaterial. We
--      want closed pricing-model versions to survive their source
--      action being aged out, so SET NULL is correct: the version
--      content is the source of truth, and the audit chain back to
--      the action is best-effort.
--
-- We add the new constraints as NOT VALID. The default Postgres
-- behavior on `ADD CONSTRAINT FOREIGN KEY` is to scan the table to
-- verify existing rows, but pricing_models has FORCE ROW LEVEL
-- SECURITY enabled, and the verification scan runs under the
-- migration role (reeve, not superuser), which trips the
-- "tenant context required" guard from app_current_tenant_id().
-- NOT VALID skips that scan: the new constraints apply to every
-- INSERT/UPDATE going forward, but we don't re-validate the existing
-- rows. Since we wrote every existing row, and every existing row
-- already satisfies the underlying FK (it satisfied the prior
-- constraint), this is safe.

ALTER TABLE pricing_models
    DROP CONSTRAINT pricing_models_tenant_id_fkey;

ALTER TABLE pricing_models
    ADD  CONSTRAINT pricing_models_tenant_id_fkey
        FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE NOT VALID;

ALTER TABLE pricing_models
    DROP CONSTRAINT pricing_models_source_action_id_fkey;

ALTER TABLE pricing_models
    ADD  CONSTRAINT pricing_models_source_action_id_fkey
        FOREIGN KEY (source_action_id) REFERENCES actions(id) ON DELETE SET NULL NOT VALID;

-- migrate:down

ALTER TABLE pricing_models
    DROP CONSTRAINT pricing_models_tenant_id_fkey;

ALTER TABLE pricing_models
    ADD  CONSTRAINT pricing_models_tenant_id_fkey
        FOREIGN KEY (tenant_id) REFERENCES tenants(id) NOT VALID;

ALTER TABLE pricing_models
    DROP CONSTRAINT pricing_models_source_action_id_fkey;

ALTER TABLE pricing_models
    ADD  CONSTRAINT pricing_models_source_action_id_fkey
        FOREIGN KEY (source_action_id) REFERENCES actions(id) NOT VALID;
