-- migrate:up

-- Voice-call lifecycle. Telnyx delivers a call's events asynchronously
-- across three webhooks (call.initiated → call.recording.saved →
-- call.transcription) and we need a place to stash the partial state
-- between them: the customer/conversation match (decided at
-- call.initiated), the recording object key in R2 (decided at
-- recording.saved), and the eventual message id in the messages
-- table (decided at call.transcription).
--
-- Voice messages live in `messages` with channel='voice' and
-- body=transcript. The transcript is the agent-readable artifact;
-- the recording is the durable record (kept indefinitely in R2 for
-- the design partner's audit + apprentice training corpus).

CREATE TABLE voice_calls (
    tenant_id              UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- Telnyx's call_session_id (or call_leg_id when session is absent).
    -- Stable across the call's lifetime; unique within (tenant, vendor).
    external_call_id       TEXT NOT NULL,
    external_vendor        TEXT NOT NULL DEFAULT 'telnyx',
    -- Telnyx's call_control_id — opaque handle used to instruct Telnyx
    -- to answer / play audio / record. Captured at call.initiated so a
    -- duplicate webhook doesn't trigger a second answer.
    call_control_id        TEXT NOT NULL,
    -- The customer + conversation we matched the call to. Customer
    -- find-or-created by phone at call.initiated; conversation found
    -- or created keyed (vendor, customer_phone) — same scheme as SMS,
    -- so a customer's voice and SMS land in the same conversation.
    customer_id            UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    conversation_id        UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    from_number            TEXT NOT NULL,
    to_number              TEXT NOT NULL,
    -- Lifecycle timestamps. NULL until the corresponding event fires.
    answered_at            TIMESTAMPTZ,
    recording_saved_at     TIMESTAMPTZ,
    transcribed_at         TIMESTAMPTZ,
    -- Recording artifact (R2). Object key is
    -- `recordings/<tenant_id>/<call_id>.<format>`.
    recording_object_key   TEXT,
    recording_format       TEXT,
    recording_duration_seconds INTEGER,
    -- The voice message in messages (created at transcription time).
    -- NULL until then.
    message_id             UUID REFERENCES messages(id) ON DELETE SET NULL,
    initiated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, external_call_id)
);

CREATE INDEX voice_calls_customer_idx ON voice_calls (tenant_id, customer_id);
CREATE INDEX voice_calls_conversation_idx ON voice_calls (tenant_id, conversation_id);

CREATE TRIGGER voice_calls_set_updated_at BEFORE UPDATE ON voice_calls
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE voice_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_calls FORCE ROW LEVEL SECURITY;
CREATE POLICY voice_calls_tenant_isolation ON voice_calls
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS voice_calls;
