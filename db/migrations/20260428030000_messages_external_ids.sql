-- migrate:up

-- External-vendor identifiers for messages and conversations. Lets us
-- dedupe ingested messages by vendor message id and reconstruct
-- conversation threads by vendor thread id.

ALTER TABLE messages
    ADD COLUMN external_id              TEXT,
    ADD COLUMN external_vendor          TEXT,
    ADD COLUMN subject                  TEXT,
    ADD COLUMN body_html                TEXT,
    ADD COLUMN in_reply_to_external_id  TEXT,
    ADD COLUMN received_at              TIMESTAMPTZ;

-- Dedup key: a given (tenant, vendor, external_id) maps to one row.
-- NULL external_id is allowed (system messages, agent-internal, etc.).
CREATE UNIQUE INDEX messages_external_id_unique
    ON messages (tenant_id, external_vendor, external_id)
    WHERE external_id IS NOT NULL;

ALTER TABLE conversations
    ADD COLUMN external_thread_id     TEXT,
    ADD COLUMN external_thread_vendor TEXT;

CREATE UNIQUE INDEX conversations_external_thread_unique
    ON conversations (tenant_id, external_thread_vendor, external_thread_id)
    WHERE external_thread_id IS NOT NULL;

-- migrate:down

DROP INDEX IF EXISTS conversations_external_thread_unique;
ALTER TABLE conversations
    DROP COLUMN IF EXISTS external_thread_vendor,
    DROP COLUMN IF EXISTS external_thread_id;

DROP INDEX IF EXISTS messages_external_id_unique;
ALTER TABLE messages
    DROP COLUMN IF EXISTS received_at,
    DROP COLUMN IF EXISTS in_reply_to_external_id,
    DROP COLUMN IF EXISTS body_html,
    DROP COLUMN IF EXISTS subject,
    DROP COLUMN IF EXISTS external_vendor,
    DROP COLUMN IF EXISTS external_id;
