-- migrate:up

-- A booking-to-FSM projection is one logical intent. The reconciler may run
-- more than once (or two pollers may race) while a booking is missing its
-- sync action; without a database guard, duplicate sync actions would each
-- create an HCP job because the vendor-side createJob call is not idempotent
-- by Reeve booking id.
CREATE UNIQUE INDEX actions_sync_booking_to_fsm_unique
  ON actions (tenant_id, action_type, (payload->>'bookingId'))
  WHERE action_type = 'sync_booking_to_fsm'
    AND payload ? 'bookingId';

-- migrate:down

DROP INDEX IF EXISTS actions_sync_booking_to_fsm_unique;
