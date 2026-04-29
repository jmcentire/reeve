-- migrate:up

-- Audit trails for an individual action are read by joining
-- `events.payload->>'action_id'` to the action id. Without an index
-- this scans the partition; the events table grows monotonically, so
-- this becomes a perf landmine inside a quarter. Partial index keeps
-- it cheap for events that don't carry an action_id (auth events,
-- inbound message events, etc.).

CREATE INDEX events_payload_action_id_idx
    ON events ((payload ->> 'action_id'))
    WHERE payload ? 'action_id';

-- migrate:down

DROP INDEX IF EXISTS events_payload_action_id_idx;
