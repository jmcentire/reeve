-- migrate:up

-- GAP-F-002: ship-time authoritative containment must distinguish a
-- HUMAN-approved action (the operator deliberately approved/edited it in
-- the review queue) from one the hypervisor AUTO-approved for shipping
-- (phase-3 / phase-2 routine path, no human in the loop). Both land in a
-- shippable disposition ('approved'/'edited'), but they get different
-- ship-time treatment:
--
--   auto_shipped = false (default): the operator's approval STANDS. The
--     ship-time gate re-runs preflight + policies + the hypervisor
--     decision, but a human-approved action is NOT re-queued merely
--     because the re-run decision says 'queue' (e.g. phase==1). Only an
--     explicit REJECT (capability denial, policy violation) blocks it.
--
--   auto_shipped = true: NO human reviewed this. The ship-time gate
--     REQUIRES the re-run decision kind === 'ship'. A phase demotion
--     (3→1) or a re-classification to sensitive/restricted since
--     proposal flips the re-run to 'queue', and the action is requeued
--     rather than shipped — catching the demotion at the external-
--     mutation moment.
--
-- Default false is the safe value for every existing row: all current
-- actions reached a shippable state via the human review queue
-- (decideAction), so treating them as human-approved preserves the
-- existing operator-approve → ship happy path.

ALTER TABLE actions
    ADD COLUMN auto_shipped BOOLEAN NOT NULL DEFAULT false;

-- migrate:down

ALTER TABLE actions
    DROP COLUMN IF EXISTS auto_shipped;
