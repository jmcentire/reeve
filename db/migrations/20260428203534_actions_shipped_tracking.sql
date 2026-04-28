-- migrate:up

-- Adds ship-side fields to actions. The disposition column already
-- captures the operator's decision (approved | edited | rejected) and
-- terminal failure (failed); these new fields capture what happened at
-- the vendor adapter side after a successful operator approval.
--
-- shipped_at:       set when the outbound shipper successfully calls
--                   the underlying vendor adapter. Disposition stays
--                   'approved' or 'edited' — the operator's decision
--                   is invariant.
-- external_send_id: the vendor's id for the resulting artifact (Gmail
--                   message id, etc.). Useful for follow-up dedup and
--                   for the future "we already sent this" guard.

ALTER TABLE actions
    ADD COLUMN shipped_at        TIMESTAMPTZ,
    ADD COLUMN external_send_id  TEXT;

-- Partial index over actions still waiting to ship — the outbound cycle
-- query selects on this exact predicate. Tenants with no pending sends
-- never appear in the index, so the cycle is cheap.
CREATE INDEX actions_shippable_idx
    ON actions (tenant_id, created_at ASC)
    WHERE disposition IN ('approved', 'edited') AND shipped_at IS NULL;

-- migrate:down

DROP INDEX IF EXISTS actions_shippable_idx;
ALTER TABLE actions
    DROP COLUMN IF EXISTS external_send_id,
    DROP COLUMN IF EXISTS shipped_at;
