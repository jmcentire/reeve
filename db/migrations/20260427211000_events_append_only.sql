-- migrate:up

-- The append-only event log. Every webhook received, every agent action
-- proposed, every state mutation eventually writes here. Triggers on
-- business tables (added in Sprint 5+) will write events automatically;
-- application code can also write events explicitly via persistence/events.ts.
--
-- Append-only enforcement: triggers reject UPDATE, DELETE, TRUNCATE.
-- Even table owners are blocked unless they DROP TRIGGER first (which is
-- itself an extreme operation that would be visible to any auditor).
--
-- This is the audit chain. Once written, an event is canonical.

CREATE TABLE events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    event_type      TEXT NOT NULL,                          -- e.g. 'message_received', 'action_approved', 'webhook_received'
    actor           TEXT NOT NULL,                          -- 'system' | 'operator:<id>' | 'agent:<role>' | 'customer:<id>' | 'webhook:<vendor>'
    correlation_id  UUID,                                   -- ties an event to its origin (a request, a conversation turn)
    payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX events_tenant_occurred_idx ON events(tenant_id, occurred_at DESC);
CREATE INDEX events_correlation_idx ON events(correlation_id) WHERE correlation_id IS NOT NULL;
CREATE INDEX events_event_type_idx ON events(tenant_id, event_type, occurred_at DESC);

-- Append-only invariant: any UPDATE, DELETE, or TRUNCATE raises.
CREATE OR REPLACE FUNCTION events_append_only() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'events table is append-only; UPDATE, DELETE, TRUNCATE are forbidden'
        USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER events_no_update BEFORE UPDATE ON events
    FOR EACH STATEMENT EXECUTE FUNCTION events_append_only();
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
    FOR EACH STATEMENT EXECUTE FUNCTION events_append_only();
CREATE TRIGGER events_no_truncate BEFORE TRUNCATE ON events
    FOR EACH STATEMENT EXECUTE FUNCTION events_append_only();

ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON events USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS events;
DROP FUNCTION IF EXISTS events_append_only();
