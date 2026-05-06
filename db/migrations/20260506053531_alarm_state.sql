-- migrate:up

-- Slice 6 of the production-stability roadmap: alarm-as-code state.
-- Cluster-wide idempotency for alarm dispatch. Each alarm has at most
-- one active row; transitions are guarded by ON CONFLICT predicates.
--
-- Lifecycle:
--   first fire:  INSERT (alarm_id, fired_at=now(), cleared_at=NULL)
--   re-fire (after cleared + cooldown): UPDATE fired_at=now(), cleared_at=NULL
--   clear:       UPDATE cleared_at=now() where cleared_at IS NULL
--
-- Suppression: while a row has cleared_at IS NULL, all instances see
-- "currently firing" and skip dispatch.

CREATE TABLE alarm_state (
  alarm_id            text PRIMARY KEY,
  fired_at            timestamptz NOT NULL DEFAULT now(),
  cleared_at          timestamptz,
  last_observed_value text,
  -- Forensic: which instance won the most recent fire transition.
  last_fired_by       text
);

-- For listing currently-firing alarms (operator UI / debugging).
CREATE INDEX alarm_state_active_idx
  ON alarm_state (alarm_id)
  WHERE cleared_at IS NULL;

-- migrate:down

DROP INDEX IF EXISTS alarm_state_active_idx;
DROP TABLE IF EXISTS alarm_state;
