-- migrate:up

-- GAP-F-007(c): a ship lease so two overlapping outbound-shipper ticks
-- never both grab the same approved-but-unshipped action.
--
-- ship_lease_until: when set and in the future, the action is leased to
--   a shipper pass that is mid-flight. The claim path
--   (listShippableActions) selects candidate rows with FOR UPDATE SKIP
--   LOCKED and, in the SAME transaction, stamps this column. A second
--   tick running concurrently either (a) skips the row-locked candidate
--   (SKIP LOCKED) or (b) sees a live lease and filters it out. The lease
--   is advisory: it expires on its own so a crashed shipper does not
--   strand the action — the next tick after expiry re-leases it. The
--   operation_manifest (GAP-F-006) is the load-bearing guard against a
--   duplicate VENDOR call; this lease just keeps two ticks from doing
--   redundant work on the same row in the common (non-crash) case.

ALTER TABLE actions
    ADD COLUMN ship_lease_until TIMESTAMPTZ;

-- Replace the shippable partial index so the leased-rows filter is cheap.
-- The claim query now also excludes rows with a live lease; keep the
-- index aligned with the predicate. We cannot reference now() in a
-- partial-index predicate (not immutable), so the index stays on the
-- disposition + shipped_at predicate and the lease filter is applied at
-- query time against the (already small) candidate set.
-- (No index change needed — actions_shippable_idx still covers the scan.)

-- migrate:down

ALTER TABLE actions
    DROP COLUMN IF EXISTS ship_lease_until;
