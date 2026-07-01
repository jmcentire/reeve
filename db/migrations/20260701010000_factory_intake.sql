-- migrate:up

-- Software-factory Phase 1 — intake + comprehensiveness review loop
-- (docs/plans/06-software-factory-pipeline.md, Phase 1).
--
-- Three per-tenant business tables. Every one carries tenant_id + an RLS
-- policy on the canonical FAIL-CLOSED helper public.app_current_tenant_id()
-- (RAISEs when tenant context is unset, so a query that forgets
-- withTenant(...) errors instead of silently seeing an empty table — the
-- 20260613102802_tickets_rls_fail_closed lesson). FORCE ROW LEVEL SECURITY
-- so the policy applies even to the table owner (the reeve app role).
--
-- INJECTION-RESISTANCE (why the columns are STRUCTURED, not one free-text
-- body): the comprehensiveness gate (src/domain/factory/comprehensiveness.ts)
-- decides comprehensive-vs-needs_info from the PRESENCE and SUBSTANCE of
-- these discrete fields, never by parsing prose for keywords. A malicious
-- submission body cannot flip its own verdict because there is no single
-- body to parse — each rule reads exactly one structured field.

CREATE TABLE factory_submissions (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id            UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

    -- What the user is submitting. A TECH SPEC is never a distinct kind — it
    -- is the OPTIONAL tech_spec column below, never required by the gate.
    kind                 TEXT NOT NULL
                         CHECK (kind IN ('spec', 'feature_request', 'bug')),

    -- Submission identity. Nullable so the no-JS PRG wizard can create the
    -- draft row from the kind step (before the title step); the wizard
    -- enforces presence before advancing, and the bounds guard real titles.
    title                TEXT
                         CHECK (title IS NULL OR length(title) BETWEEN 1 AND 200),

    -- Lifecycle. Matches FactorySubmissionStatus (src/domain/factory/types.ts /
    -- src/factory/types.ts). Starts at 'intake'; the codified gate promotes to
    -- 'comprehensive' or (after the round cap) to 'needs_info'.
    status               TEXT NOT NULL DEFAULT 'intake'
                         CHECK (status IN (
                           'intake', 'needs_info', 'comprehensive', 'generating',
                           'in_demo', 'approved', 'merged', 'rejected'
                         )),

    -- Who submitted (operator id string, or 'system' for machine-authored).
    submitted_by         TEXT,

    -- STRUCTURED intake fields the gate reads. All nullable: an incomplete
    -- submission MUST be able to persist so the gate can flag the gap and
    -- request info — completeness is the gate's job, not a NOT NULL constraint.
    problem_statement    TEXT,
    acceptance_criteria  TEXT,
    affected_surface     TEXT,
    concrete_example     TEXT,
    additive_scope       TEXT,

    -- OPTIONAL tech spec — NEVER required by the intake gate.
    tech_spec            TEXT,

    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX factory_submissions_tenant_status_idx
    ON factory_submissions (tenant_id, status, created_at DESC);

ALTER TABLE factory_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE factory_submissions FORCE ROW LEVEL SECURITY;
CREATE POLICY factory_submissions_tenant_isolation ON factory_submissions
    USING (tenant_id = public.app_current_tenant_id())
    WITH CHECK (tenant_id = public.app_current_tenant_id());

CREATE TRIGGER factory_submissions_set_updated_at
    BEFORE UPDATE ON factory_submissions
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE factory_submissions IS
    'Software-factory Phase 1 intake. One row per SPEC / FEATURE_REQUEST / BUG submission, with the STRUCTURED fields the codified comprehensiveness gate reads. tech_spec is optional, never required.';

-- One row per comprehensiveness review round. Append-only history: the gate
-- records its verdict + the gaps it found every round.
CREATE TABLE factory_reviews (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    submission_id  UUID NOT NULL REFERENCES factory_submissions(id) ON DELETE CASCADE,
    round          INTEGER NOT NULL CHECK (round >= 1),
    verdict        TEXT NOT NULL
                   CHECK (verdict IN ('comprehensive', 'needs_info', 'feedback')),
    -- The gaps the codified rules found this round: [{ ruleId, detail }].
    gaps           JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX factory_reviews_submission_round_idx
    ON factory_reviews (tenant_id, submission_id, round);

ALTER TABLE factory_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE factory_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY factory_reviews_tenant_isolation ON factory_reviews
    USING (tenant_id = public.app_current_tenant_id())
    WITH CHECK (tenant_id = public.app_current_tenant_id());

COMMENT ON TABLE factory_reviews IS
    'One row per comprehensiveness review round for a submission. Records the codified gate verdict and the structured gaps it found.';

-- Emitted when the gate hits the autonomous round cap with unresolved gaps:
-- the structured questions the user must answer. answered_at is set when the
-- user responds (nullable = still outstanding).
CREATE TABLE factory_info_requests (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    submission_id  UUID NOT NULL REFERENCES factory_submissions(id) ON DELETE CASCADE,
    round          INTEGER NOT NULL CHECK (round >= 1),
    -- The structured questions derived from the gaps: [{ ruleId, question }].
    questions      JSONB NOT NULL DEFAULT '[]'::jsonb,
    answered_at    TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX factory_info_requests_submission_round_idx
    ON factory_info_requests (tenant_id, submission_id, round);

ALTER TABLE factory_info_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE factory_info_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY factory_info_requests_tenant_isolation ON factory_info_requests
    USING (tenant_id = public.app_current_tenant_id())
    WITH CHECK (tenant_id = public.app_current_tenant_id());

COMMENT ON TABLE factory_info_requests IS
    'Structured information requests the codified gate emits after the autonomous round cap with unresolved gaps. answered_at nullable = still outstanding.';

-- App-role grants. Tables created by a migration run as `reeve` are already
-- owned by (and fully accessible to) reeve; this explicit, least-privilege
-- grant makes the intent legible and keeps the tables reachable even if a
-- migration is ever run by a different owner. Guarded so a fresh dev DB
-- without the role still applies the migration (mirrors platform_admins).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reeve') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON factory_submissions TO reeve;
    GRANT SELECT, INSERT, UPDATE, DELETE ON factory_reviews TO reeve;
    GRANT SELECT, INSERT, UPDATE, DELETE ON factory_info_requests TO reeve;
  END IF;
END
$$;

-- migrate:down

DROP TABLE IF EXISTS factory_info_requests;
DROP TABLE IF EXISTS factory_reviews;
DROP TABLE IF EXISTS factory_submissions;
