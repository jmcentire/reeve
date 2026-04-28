-- migrate:up

-- Conversations are customer-keyed threads. The same customer reaching out
-- via SMS, voice, email, etc. produces messages on a single conversation
-- thread, channel-tagged. Cross-channel customer dedup happens elsewhere
-- (src/domain/customer-dedup.ts in Sprint 4); this migration just provides
-- the storage shape.

CREATE TABLE conversations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    customer_id     UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    last_message_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    status          TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'archived')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX conversations_customer_idx ON conversations(customer_id);
CREATE INDEX conversations_last_message_idx ON conversations(tenant_id, last_message_at DESC);

CREATE TABLE messages (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    conversation_id     UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    customer_id         UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    direction           TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
    channel             TEXT NOT NULL CHECK (channel IN ('sms', 'voice', 'email', 'web', 'system')),
    body                TEXT,                          -- text body (sms/email/web); voice transcript here
    voice_recording_url TEXT,                          -- pointer to R2 for voice
    author_operator_id  UUID REFERENCES operators(id), -- the operator if outbound was approved by a human
    action_id           UUID,                          -- forward-ref to actions; FK added in 20260427211100
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX messages_conversation_idx ON messages(conversation_id, created_at);
CREATE INDEX messages_tenant_created_idx ON messages(tenant_id, created_at DESC);

-- Bump conversation.last_message_at on every new message.
CREATE OR REPLACE FUNCTION update_conversation_last_message_at() RETURNS TRIGGER AS $$
BEGIN
    UPDATE conversations
       SET last_message_at = NEW.created_at
     WHERE id = NEW.conversation_id;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER messages_update_conversation_last_message_at
    AFTER INSERT ON messages
    FOR EACH ROW EXECUTE FUNCTION update_conversation_last_message_at();

ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON conversations USING (tenant_id = app_current_tenant_id());

ALTER TABLE messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON messages USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS messages;
DROP TABLE IF EXISTS conversations;
DROP FUNCTION IF EXISTS update_conversation_last_message_at();
