-- migrate:up

-- Software-factory Phase 4 — approve / feedback / gated merge
-- (docs/plans/06-software-factory-pipeline.md, Phase 4).
--
-- Two changes:
--   (1) factory_module_manifests — the content-addressed SoD manifest REVISION
--       CHAIN. Revision 0 is the genesis manifest captured at generation +
--       verification time (gate outcomes, implementer/verifier, tier); each
--       recorded human approval appends a NEW revision that references the prior
--       revision's digest (hash-chain, gap register 436f78136a9e). The stored
--       `manifest` JSONB is EXACTLY the object decideMerge (src/factory/
--       merge-gate.ts) re-digests + re-verifies, so the approval is bound to the
--       precise artifact it reviewed.
--   (2) factory_submissions gains `auto_merge` (per-submission toggle, default
--       OFF) and a new `changes_requested` status.
--
-- factory_module_manifests carries tenant_id (the OWNER that submitted) + an RLS
-- policy on the canonical FAIL-CLOSED helper public.app_current_tenant_id()
-- (RAISEs when tenant context is unset — the 20260613102802_tickets_rls_fail_closed
-- lesson). FORCE ROW LEVEL SECURITY so the policy binds even the reeve app role.
-- The chain is APPEND-ONLY at the application layer: rows are immutable once
-- written (no updated_at, no UPDATE path in persistence).

CREATE TABLE factory_module_manifests (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id          UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

    -- The submission this module (and its manifest chain) belongs to.
    submission_id      UUID NOT NULL
                       REFERENCES factory_submissions(id) ON DELETE CASCADE,

    -- The plugin/module id ('namespace.name') the manifest is for.
    module_id          TEXT NOT NULL
                       CHECK (length(module_id) BETWEEN 1 AND 200),

    -- Revision number. 0 = genesis (generated + verified, no approvers); each
    -- recorded approval increments it.
    revision           INTEGER NOT NULL CHECK (revision >= 0),

    -- What produced this revision: 'genesis' (the generated/verified manifest)
    -- or 'approval' (a human approval appended a revision).
    kind               TEXT NOT NULL CHECK (kind IN ('genesis', 'approval')),

    -- sha256(canonical(manifest)) — the content-address of THIS revision.
    digest             TEXT NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),

    -- The digest of the PRIOR revision (the chain link). NULL only for genesis.
    previous_digest    TEXT CHECK (previous_digest IS NULL OR previous_digest ~ '^[0-9a-f]{64}$'),

    -- For an 'approval' revision: the raw identity the approver approved as
    -- (a git-style email), and the enrolled-human id it resolved to via
    -- identity.ts (DENY-wins). NULL on the genesis revision.
    approver_identity  TEXT,
    approver_human_id  TEXT,

    -- The FULL FactorySodManifest at this revision — exactly the object the
    -- merge gate re-digests. Storing it (not just the digest) is what lets the
    -- gate verify tamper-evidence and read the approver set at merge time.
    manifest           JSONB NOT NULL,

    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- One row per revision, and the digest is unique within a submission's
    -- chain (content-address). Genesis is enforced application-side as the only
    -- revision 0.
    UNIQUE (tenant_id, submission_id, revision),
    UNIQUE (tenant_id, submission_id, digest)
);

-- Latest-revision lookup (the merge gate + review surface read the head).
CREATE INDEX factory_module_manifests_head_idx
    ON factory_module_manifests (tenant_id, submission_id, revision DESC);

ALTER TABLE factory_module_manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE factory_module_manifests FORCE ROW LEVEL SECURITY;
CREATE POLICY factory_module_manifests_tenant_isolation ON factory_module_manifests
    USING (tenant_id = public.app_current_tenant_id())
    WITH CHECK (tenant_id = public.app_current_tenant_id());

COMMENT ON TABLE factory_module_manifests IS
    'Software-factory Phase 4 SoD manifest revision chain. Revision 0 = genesis (generated + verified); each human approval appends a revision referencing the prior digest (hash-chain). manifest JSONB is exactly what decideMerge re-digests. Append-only, RLS-forced to the owner tenant.';

-- Per-submission auto-merge toggle (plan 06 Phase 4.3; Jeremy 2026-07-01
-- merge-policy decision 28affc60f6e2). DEFAULT OFF: an ALLOW decision still
-- requires an explicit promote action unless this is turned on.
ALTER TABLE factory_submissions
    ADD COLUMN auto_merge BOOLEAN NOT NULL DEFAULT false;

-- Extend the submission status set with 'changes_requested' (Phase 4 feedback
-- verdict). Drop the auto-named inline CHECK and re-add it with the new value.
ALTER TABLE factory_submissions
    DROP CONSTRAINT IF EXISTS factory_submissions_status_check;
ALTER TABLE factory_submissions
    ADD CONSTRAINT factory_submissions_status_check CHECK (status IN (
        'intake', 'needs_info', 'comprehensive', 'generating',
        'in_demo', 'approved', 'changes_requested', 'merged', 'rejected'
    ));

-- App-role grants. Tables created by a migration run as `reeve` are already
-- owned by (and fully accessible to) reeve; this explicit, least-privilege
-- grant makes the intent legible and keeps the table reachable even if a
-- migration is ever run by a different owner. Guarded so a fresh dev DB without
-- the role still applies the migration (mirrors factory_intake).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reeve') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON factory_module_manifests TO reeve;
  END IF;
END
$$;

-- migrate:down

ALTER TABLE factory_submissions
    DROP CONSTRAINT IF EXISTS factory_submissions_status_check;
ALTER TABLE factory_submissions
    ADD CONSTRAINT factory_submissions_status_check CHECK (status IN (
        'intake', 'needs_info', 'comprehensive', 'generating',
        'in_demo', 'approved', 'merged', 'rejected'
    ));
ALTER TABLE factory_submissions DROP COLUMN IF EXISTS auto_merge;
DROP TABLE IF EXISTS factory_module_manifests;
