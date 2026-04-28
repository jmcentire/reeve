-- migrate:up

-- An "action" is a proposed mutation by the agent: send a message, book an
-- appointment, issue a refund, etc. Every action goes through the hypervisor
-- (Sprint 5) which classifies it into a review class, scores confidence,
-- and decides ship | queue-for-review | reject. In Phase 1 every action
-- queues for operator review regardless of confidence.
--
-- The actions table represents both the queued review item and the final
-- disposition (shipped / edited / rejected / shipped_auto in Phase 3).

CREATE TABLE actions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    proposed_by     TEXT NOT NULL,                                       -- 'receptionist' | 'scheduler' | 'pricing' | 'collections' | 'summarizer' | 'operator-facing'
    action_type     TEXT NOT NULL,                                       -- 'send_sms' | 'book_appointment' | 'issue_refund' | etc.
    review_class    TEXT NOT NULL
                    CHECK (review_class IN ('routine', 'standard', 'sensitive', 'restricted')),
    confidence      DOUBLE PRECISION NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    payload         JSONB NOT NULL,                                      -- structured proposal; schema per action_type
    -- Provenance: what the agent observed, inferred, checked, decided. Lives
    -- alongside payload so the operator (and future audits) can see *why*.
    rationale       JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- Disposition transitions: pending -> (approved | edited | rejected | shipped_auto | failed)
    --   shipped_auto: hypervisor shipped without review (Phase 3 routine class)
    --   approved:     operator approved the proposal as-is
    --   edited:       operator approved a modified version (final form in payload_final)
    --   rejected:     operator declined; action is a no-op
    --   failed:       shipped, but the underlying side effect (SMS send, etc.) failed
    disposition     TEXT NOT NULL DEFAULT 'pending'
                    CHECK (disposition IN ('pending', 'approved', 'edited', 'rejected', 'shipped_auto', 'failed')),
    payload_final   JSONB,                                                -- the actual payload that shipped (post-edit if edited)
    operator_id     UUID REFERENCES operators(id),                        -- the operator who decided (if non-auto)
    decided_at      TIMESTAMPTZ,                                          -- when disposition resolved
    -- Cross-references for the action's domain
    customer_id     UUID REFERENCES customers(id),
    conversation_id UUID REFERENCES conversations(id),
    correlation_id  UUID,                                                 -- ties to the inbound event
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX actions_tenant_pending_idx ON actions(tenant_id, created_at DESC)
    WHERE disposition = 'pending';
CREATE INDEX actions_tenant_disposition_idx
    ON actions(tenant_id, disposition, created_at DESC);
CREATE INDEX actions_correlation_idx ON actions(correlation_id)
    WHERE correlation_id IS NOT NULL;

CREATE TRIGGER actions_set_updated_at BEFORE UPDATE ON actions
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE actions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON actions USING (tenant_id = app_current_tenant_id());

-- Now that actions exists, add the deferred FK from messages.action_id.
-- NOT VALID skips the validation scan; messages is empty at migration time
-- so there is nothing to validate. The FK still enforces validity on every
-- new insert/update of messages.action_id. Validating later would require
-- bypassing FORCE ROW LEVEL SECURITY which the application role cannot do.
ALTER TABLE messages
    ADD CONSTRAINT messages_action_fk
    FOREIGN KEY (action_id) REFERENCES actions(id) ON DELETE SET NULL
    NOT VALID;

-- migrate:down

ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_action_fk;
DROP TABLE IF EXISTS actions;
