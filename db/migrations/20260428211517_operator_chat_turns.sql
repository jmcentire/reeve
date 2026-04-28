-- migrate:up

-- Operator chat. The conversational seam between an operator and reeve
-- itself — distinct from customer conversations (which live in
-- conversations + messages). Each turn is one of:
--   - operator: the operator's typed input
--   - agent:    reeve's response (drafted by the operator-facing agent)
--   - system:   structured events (policy updates, action references)
--
-- Append-only by convention. tool_calls captures any structured side
-- effects the agent emitted (lookups, render-view requests). action_id
-- is set when the operator's message resulted in a queued action that
-- the operator will need to approve from the review queue.

CREATE TABLE operator_chat_turns (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    operator_id     UUID NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
    role            TEXT NOT NULL CHECK (role IN ('operator', 'agent', 'system')),
    content         TEXT NOT NULL,
    -- Free-form structured payload: tool calls the agent emitted, lookup
    -- results we surfaced inline, etc. Always JSONB for forward-compat.
    payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
    action_id       UUID REFERENCES actions(id) ON DELETE SET NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX operator_chat_turns_tenant_operator_idx
    ON operator_chat_turns (tenant_id, operator_id, created_at DESC);

ALTER TABLE operator_chat_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_chat_turns FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON operator_chat_turns
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS operator_chat_turns;
