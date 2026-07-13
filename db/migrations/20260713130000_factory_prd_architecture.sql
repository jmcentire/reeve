-- migrate:up

-- Software-factory PRD-refinement + architecture-agreement loop — the FRONT
-- HALF of the founder's canonical pipeline (see src/agents/factory-analyst.ts).
--
-- Two new per-tenant tables plus an additive extension of the submission
-- status set. Every table carries tenant_id + an RLS policy on the canonical
-- FAIL-CLOSED helper public.app_current_tenant_id() (RAISEs when tenant context
-- is unset, so a query that forgets withTenant(...) errors instead of silently
-- seeing an empty table — the 20260613102802_tickets_rls_fail_closed lesson).
-- FORCE ROW LEVEL SECURITY so the policy binds even the reeve app role. Both
-- tables are APPEND-ONLY at the application layer (no updated_at, no UPDATE path
-- in persistence) — the conversation thread and the spec-version lineage are
-- audit records, not mutable state.

-- ---------------------------------------------------------------------------
-- Extend the submission status set with the three front-half stages. Drop the
-- named CHECK and re-add it (mirrors 20260713120000_factory_merge_gate, which
-- added 'changes_requested' the same way).
-- ---------------------------------------------------------------------------
ALTER TABLE factory_submissions
    DROP CONSTRAINT IF EXISTS factory_submissions_status_check;
ALTER TABLE factory_submissions
    ADD CONSTRAINT factory_submissions_status_check CHECK (status IN (
        'intake', 'needs_info', 'comprehensive',
        'refining', 'architecture_proposed', 'architecture_agreed',
        'generating', 'in_demo', 'approved', 'changes_requested',
        'merged', 'rejected'
    ));

-- ---------------------------------------------------------------------------
-- One row per participant turn in a submission's refinement conversation.
-- Append-only: role/turn_kind/content/payload. The STRUCTURED payload (jsonb)
-- is the source of truth for what the agent proposed (a clarifying question's
-- suggestions, the PRD summary, the architecture doc); content is the
-- human-readable rendering.
-- ---------------------------------------------------------------------------
CREATE TABLE factory_submission_conversations (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    submission_id  UUID NOT NULL REFERENCES factory_submissions(id) ON DELETE CASCADE,

    -- Monotonic ordering within a submission's thread (1-based). The UNIQUE
    -- constraint below is also the concurrency guard: two simultaneous appends
    -- computing the same next seq collide and one loses (fail-closed — never a
    -- silently reordered thread).
    seq            INTEGER NOT NULL CHECK (seq >= 1),

    role           TEXT NOT NULL CHECK (role IN ('operator', 'agent', 'system')),

    turn_kind      TEXT NOT NULL CHECK (turn_kind IN (
                     'message', 'question', 'prd_summary',
                     'architecture_proposal', 'system_note'
                   )),

    -- Human-readable text (the question, the narrative, the system note). May be
    -- empty when the turn is purely structured.
    content        TEXT NOT NULL DEFAULT '',

    -- Structured payload: { suggestions } for a question, the FactoryPrdSummary
    -- for prd_summary, the FactoryArchitectureDoc for architecture_proposal.
    payload        JSONB NOT NULL DEFAULT '{}'::jsonb,

    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),

    UNIQUE (tenant_id, submission_id, seq)
);

CREATE INDEX factory_submission_conversations_thread_idx
    ON factory_submission_conversations (tenant_id, submission_id, seq);

ALTER TABLE factory_submission_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE factory_submission_conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY factory_submission_conversations_tenant_isolation
    ON factory_submission_conversations
    USING (tenant_id = public.app_current_tenant_id())
    WITH CHECK (tenant_id = public.app_current_tenant_id());

COMMENT ON TABLE factory_submission_conversations IS
    'Append-only PRD-refinement + architecture conversation thread for a factory submission. One row per turn (operator/agent/system); payload jsonb carries the structured question/PRD/architecture the agent proposed. RLS-forced to the tenant.';

-- ---------------------------------------------------------------------------
-- SPEC VERSION LINEAGE. One row per locked spec (PRD + agreed architecture).
-- version is monotonic (v1 first); parent_digest links to the prior version's
-- digest (null for v1). digest = sha256(canonical(prd + architecture)) — the
-- content-address that a later generation run binds as the SoD manifest's
-- specDigest. A post-lock amendment mints a NEW version referencing its parent.
-- ---------------------------------------------------------------------------
CREATE TABLE factory_spec_versions (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    submission_id  UUID NOT NULL REFERENCES factory_submissions(id) ON DELETE CASCADE,

    version        INTEGER NOT NULL CHECK (version >= 1),

    -- sha256(canonical(prd + architecture)) — the content-address of THIS spec.
    digest         TEXT NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),

    -- The prior version's digest (the lineage link). NULL only for version 1.
    parent_digest  TEXT CHECK (parent_digest IS NULL OR parent_digest ~ '^[0-9a-f]{64}$'),

    -- The PRD + agreed architecture snapshots locked at this version.
    prd            JSONB NOT NULL,
    architecture   JSONB NOT NULL,

    -- Who accepted (operator id string).
    locked_by      TEXT,

    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- One row per version, and one row per content-address within a submission
    -- (re-locking byte-identical content is refused application-side; this is
    -- the belt-and-suspenders guard).
    UNIQUE (tenant_id, submission_id, version),
    UNIQUE (tenant_id, submission_id, digest)
);

CREATE INDEX factory_spec_versions_head_idx
    ON factory_spec_versions (tenant_id, submission_id, version DESC);

ALTER TABLE factory_spec_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE factory_spec_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY factory_spec_versions_tenant_isolation ON factory_spec_versions
    USING (tenant_id = public.app_current_tenant_id())
    WITH CHECK (tenant_id = public.app_current_tenant_id());

COMMENT ON TABLE factory_spec_versions IS
    'Spec version lineage for the factory front half. One row per locked spec (PRD + agreed architecture); digest is the content-address a later generation run binds as the SoD manifest specDigest; parent_digest links each amendment to its predecessor. Append-only, RLS-forced to the tenant.';

-- App-role grants. Tables created by a migration run as `reeve` are already
-- owned by (and fully accessible to) reeve; this explicit, least-privilege
-- grant makes the intent legible and keeps the tables reachable even if a
-- migration is ever run by a different owner. Guarded so a fresh dev DB without
-- the role still applies the migration (mirrors factory_intake / factory_merge_gate).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reeve') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON factory_submission_conversations TO reeve;
    GRANT SELECT, INSERT, UPDATE, DELETE ON factory_spec_versions TO reeve;
  END IF;
END
$$;

-- migrate:down

DROP TABLE IF EXISTS factory_spec_versions;
DROP TABLE IF EXISTS factory_submission_conversations;

ALTER TABLE factory_submissions
    DROP CONSTRAINT IF EXISTS factory_submissions_status_check;
ALTER TABLE factory_submissions
    ADD CONSTRAINT factory_submissions_status_check CHECK (status IN (
        'intake', 'needs_info', 'comprehensive', 'generating',
        'in_demo', 'approved', 'changes_requested', 'merged', 'rejected'
    ));
