-- migrate:up

-- Software-factory SPEC-FROZEN ACCEPTANCE ORACLE persistence (plan 06 Phase 2;
-- SOFTWARE-FACTORY.md §"the gate keys on oracle adequacy, not blast radius").
--
-- One row per frozen oracle: the set of spec-derived acceptance CHECKS + the
-- surface inventory + the adequacy verdict, bound to the spec digest it was
-- frozen from (src/factory/oracle.ts). The oracle is DERIVED FROM THE SIGNED
-- SPEC AND FROZEN BEFORE CODE — spec-shared, oracle-independent — so this table
-- is the durable record that the merge gate later binds (the SoD manifest's
-- oracleDigest references this row's digest).
--
-- Carries tenant_id (the OWNER that submitted) + an RLS policy on the canonical
-- FAIL-CLOSED helper public.app_current_tenant_id() (RAISEs when tenant context
-- is unset — the 20260613102802_tickets_rls_fail_closed lesson). FORCE ROW LEVEL
-- SECURITY so the policy binds even the reeve app role. APPEND-ONLY at the
-- application layer: rows are immutable once written (no updated_at, no UPDATE
-- path in persistence) — a frozen oracle is an audit record, not mutable state.
-- One oracle per (submission, spec_digest): re-freezing the SAME signed spec is
-- idempotent (the content-address does not change), and a NEW spec version
-- (a spec amendment) mints a NEW oracle bound to its digest.

CREATE TABLE factory_oracles (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id          UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

    -- The submission whose locked spec this oracle was frozen from.
    submission_id      UUID NOT NULL
                       REFERENCES factory_submissions(id) ON DELETE CASCADE,

    -- sha256(canonical(prd + agreed architecture)) — the SIGNED spec the oracle
    -- was frozen from (factory_spec_versions.digest). The freeze-before-code
    -- binding; the SoD manifest's specDigest must equal this.
    spec_digest        TEXT NOT NULL CHECK (spec_digest ~ '^[0-9a-f]{64}$'),

    -- sha256(canonical(oracle)) — the content-address of the frozen oracle. The
    -- SoD manifest's oracleDigest references this; the merge gate binds them.
    oracle_digest      TEXT NOT NULL CHECK (oracle_digest ~ '^[0-9a-f]{64}$'),

    -- The adequacy verdict, denormalized for cheap reads (the full verdict is
    -- re-derivable from the stored oracle). `adequate` = the authoritative gate
    -- signal; the counts + uncovered set are for the surface + audit trail.
    adequate           BOOLEAN NOT NULL,
    total_surfaces     INTEGER NOT NULL CHECK (total_surfaces >= 0),
    covered_surfaces   INTEGER NOT NULL CHECK (covered_surfaces >= 0),
    uncovered_surfaces JSONB NOT NULL DEFAULT '[]'::jsonb,

    -- The FULL FactoryOracle at freeze time (checks + surfaces + specDigest) —
    -- exactly the object src/factory/oracle.ts re-digests + re-measures at merge
    -- time. Storing it (not just the digest + booleans) is what lets the gate
    -- RE-DERIVE adequacy from the frozen artifact rather than trust a boolean.
    oracle             JSONB NOT NULL,

    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- One oracle per (submission, spec version). Re-freezing the same signed
    -- spec is idempotent; a spec amendment (new digest) mints a new row.
    UNIQUE (tenant_id, submission_id, spec_digest)
);

-- Latest-oracle + by-spec-digest lookup (the merge gate + review surface read).
CREATE INDEX factory_oracles_submission_idx
    ON factory_oracles (tenant_id, submission_id, created_at DESC);

ALTER TABLE factory_oracles ENABLE ROW LEVEL SECURITY;
ALTER TABLE factory_oracles FORCE ROW LEVEL SECURITY;
CREATE POLICY factory_oracles_tenant_isolation ON factory_oracles
    USING (tenant_id = public.app_current_tenant_id())
    WITH CHECK (tenant_id = public.app_current_tenant_id());

COMMENT ON TABLE factory_oracles IS
    'Software-factory spec-frozen acceptance-test oracle. One row per (submission, spec version): the spec-derived acceptance checks + surface inventory + adequacy verdict, content-addressed by oracle_digest and bound to spec_digest. The merge gate re-derives adequacy from the stored oracle and binds oracleDigest into the SoD manifest. Append-only, RLS-forced to the owner tenant.';

-- App-role grants. Tables created by a migration run as `reeve` are already
-- owned by (and fully accessible to) reeve; this explicit, least-privilege
-- grant makes the intent legible and keeps the table reachable even if a
-- migration is ever run by a different owner. Guarded so a fresh dev DB without
-- the role still applies the migration (mirrors factory_intake / merge_gate).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reeve') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON factory_oracles TO reeve;
  END IF;
END
$$;

-- migrate:down

DROP TABLE IF EXISTS factory_oracles;
