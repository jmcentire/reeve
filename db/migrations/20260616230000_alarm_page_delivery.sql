-- migrate:up

-- A page action needs its own stable identity. The alarm runner records this
-- at the same time it claims an alarm transition, then retries external
-- delivery with the same provider idempotency key until delivery is
-- confirmed. UUID also doubles as the durable Witness decision id.
ALTER TABLE alarm_state
  ADD COLUMN page_operation_id uuid,
  ADD COLUMN page_delivered_at timestamptz;

-- migrate:down

ALTER TABLE alarm_state
  DROP COLUMN IF EXISTS page_delivered_at,
  DROP COLUMN IF EXISTS page_operation_id;
