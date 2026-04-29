-- migrate:up

-- Promote operator_chat_turns from "append-only by convention" to
-- enforced via triggers. The chat thread is an immutable record of
-- the operator's interaction with reeve; mutating a turn would
-- silently rewrite history. Same trigger function as the events
-- table — UPDATE, DELETE, and TRUNCATE all raise.

CREATE TRIGGER operator_chat_turns_no_update BEFORE UPDATE ON operator_chat_turns
    FOR EACH STATEMENT EXECUTE FUNCTION events_append_only();
CREATE TRIGGER operator_chat_turns_no_delete BEFORE DELETE ON operator_chat_turns
    FOR EACH STATEMENT EXECUTE FUNCTION events_append_only();
CREATE TRIGGER operator_chat_turns_no_truncate BEFORE TRUNCATE ON operator_chat_turns
    FOR EACH STATEMENT EXECUTE FUNCTION events_append_only();

-- migrate:down

DROP TRIGGER IF EXISTS operator_chat_turns_no_truncate ON operator_chat_turns;
DROP TRIGGER IF EXISTS operator_chat_turns_no_delete ON operator_chat_turns;
DROP TRIGGER IF EXISTS operator_chat_turns_no_update ON operator_chat_turns;
