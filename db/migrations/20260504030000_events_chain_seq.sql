-- migrate:up

-- Add a global event sequence column so chain-head lookup and
-- chronological displays are deterministic regardless of millisecond
-- timestamp ties. JavaScript's `new Date()` produces millisecond-
-- precision timestamps, and events appended in rapid succession can
-- share the same occurred_at. Ordering by (occurred_at DESC, id DESC)
-- where id is a random UUID picks a non-deterministic winner under
-- ties — the chain-head reader sometimes returns event A when the
-- "real" most-recent event is B, producing a forked chain.
--
-- chain_seq is BIGSERIAL: a Postgres-managed strictly-monotonic
-- counter. Every INSERT gets the next value. Within a tenant (after
-- RLS filtering), `ORDER BY chain_seq DESC LIMIT 1` always returns
-- the most-recently-inserted row regardless of timestamp ties. The
-- counter is global to the events table, not per-tenant — that's
-- fine because consumers filter by tenant via RLS first, then order
-- by chain_seq within the filtered set.
--
-- Existing rows: BIGSERIAL backfills sequential values during the
-- ALTER. Pre-chain rows (this_hash='') get values too; chain
-- traversal still skips them based on the empty-hash guard.

ALTER TABLE events ADD COLUMN chain_seq BIGSERIAL NOT NULL;

-- Replace the chain-head index so it uses the new column.
DROP INDEX IF EXISTS events_tenant_chain_head_idx;
CREATE INDEX events_tenant_chain_head_idx
    ON events(tenant_id, chain_seq DESC)
    WHERE this_hash <> '';

-- Helpful secondary index for chronological displays. Operator UI
-- and chronicler both read events in insertion order; ORDER BY
-- chain_seq ASC over a tenant scope is the canonical pattern.
CREATE INDEX events_tenant_chain_seq_idx
    ON events(tenant_id, chain_seq ASC);

-- migrate:down

DROP INDEX IF EXISTS events_tenant_chain_seq_idx;
DROP INDEX IF EXISTS events_tenant_chain_head_idx;
CREATE INDEX events_tenant_chain_head_idx
    ON events(tenant_id, occurred_at DESC, id DESC)
    WHERE this_hash <> '';
ALTER TABLE events DROP COLUMN chain_seq;
