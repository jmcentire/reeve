-- migrate:up

-- Per-tenant audit of morning summaries that have been sent. The
-- morning-summary cycle runs every 15 minutes and uses this table for
-- idempotency: at most one summary per (tenant, local_date). The PK
-- prevents duplicate sends if the cycle runs multiple times during the
-- 6-AM-local hour.
--
-- local_date is the date the summary covers, in the operator's local
-- timezone — not the UTC date. This matters across DST transitions.

CREATE TABLE tenant_morning_summaries (
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    local_date      DATE NOT NULL,
    sent_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    body_text       TEXT NOT NULL,
    sent_to_email   TEXT,
    chat_turn_id    UUID,
    -- Snapshot of the metric counts that fed the summary, for audit.
    metrics         JSONB NOT NULL DEFAULT '{}'::jsonb,
    PRIMARY KEY (tenant_id, local_date)
);

CREATE INDEX tenant_morning_summaries_sent_idx
    ON tenant_morning_summaries (tenant_id, sent_at DESC);

ALTER TABLE tenant_morning_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_morning_summaries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_morning_summaries
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS tenant_morning_summaries;
