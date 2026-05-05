-- migrate:up

-- Business analyses: append-only log of questions the operator
-- asked the business-analyst agent, with the agent's answer +
-- the data it consulted to produce it. Two surfaces use this:
--
--   1. The analyst chat itself, which appends one row per Q&A
--      pair so the operator can revisit past analyses.
--   2. The saved-reports view, which lists analyses ordered by
--      created_at and lets the operator re-open them.
--
-- Append-only: rows are never updated or deleted. The application
-- role gets INSERT + SELECT only on this table; no UPDATE / DELETE
-- grant. The audit chain treats analyses as a record of what
-- decisions the operator's analyst informed.
--
-- Storage shape: question is the operator's plain question text;
-- answer is the agent's final markdown response (rendered prose
-- + optional inline tables). structured_data is an optional JSON
-- payload of any aggregations the agent called for, useful for
-- machine-readable replays. tools_called records which tools the
-- agent actually invoked so the audit can attribute conclusions
-- to inputs.
--
-- Authorization: at the route layer, only owner + bookkeeper can
-- read or insert here. RLS enforces tenant isolation; cross-
-- tenant snooping is structurally impossible.

CREATE TABLE business_analyses (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id              UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    asked_by_operator_id   UUID NOT NULL REFERENCES operators(id) ON DELETE RESTRICT,
    question               TEXT NOT NULL,
    answer                 TEXT NOT NULL,
    structured_data        JSONB NOT NULL DEFAULT '{}'::jsonb,
    tools_called           TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- Token accounting for cost-attribution dashboards. Both fields
    -- nullable so an in-flight failure that captures a partial row
    -- doesn't get blocked.
    tokens_in              INTEGER,
    tokens_out             INTEGER,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Listing index: most-recent first per tenant. The reports surface
-- is the primary reader.
CREATE INDEX business_analyses_tenant_created_idx
    ON business_analyses(tenant_id, created_at DESC);

-- Per-operator filter for "show me what I've been asking" panel.
CREATE INDEX business_analyses_operator_idx
    ON business_analyses(asked_by_operator_id, created_at DESC);

-- RLS: standard tenant_id-scoped policy.
ALTER TABLE business_analyses ENABLE ROW LEVEL SECURITY;
ALTER TABLE business_analyses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON business_analyses
    USING (tenant_id = app_current_tenant_id());

-- Append-only: the application role gets INSERT + SELECT, no
-- UPDATE / DELETE. Mirrors the events-table grant pattern.
REVOKE UPDATE, DELETE ON business_analyses FROM reeve;

-- migrate:down

DROP TABLE IF EXISTS business_analyses;
