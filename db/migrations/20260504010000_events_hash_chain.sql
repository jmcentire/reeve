-- migrate:up

-- Tessera-equivalent hash chain on the events table (#90).
--
-- Even with append-only triggers, an attacker with sufficient privilege
-- could (a) DROP TRIGGER + INSERT a backdated event, or (b) compromise
-- a backup-restore path to rewrite history. A hash chain makes both
-- detectable: every event records the hash of the previous event in the
-- tenant's chain, plus its own hash. Verification walks the chain
-- forward and recomputes; any mismatch flags tampering.
--
-- Columns:
--   prev_hash  — hex SHA-256 of the previous event's `this_hash`. NULL
--                for the first event in a tenant's chain (chain root)
--                AND for events written before this migration ran
--                (pre-chain era boundary).
--   this_hash  — hex SHA-256 of the canonical (id, tenant_id, event_type,
--                actor, correlation_id, payload, occurred_at, prev_hash)
--                tuple. Stable across recomputation as long as those
--                columns are unchanged.
--
-- Pre-existing rows: backfilled with NULL prev_hash and an empty
-- this_hash. Verification begins at the first event with a non-empty
-- this_hash per tenant. Once on the chain, every subsequent event for
-- that tenant must have a valid prev_hash linking it.
--
-- Concurrency: inserts within a single tenant serialize via a per-tenant
-- pg advisory transaction lock taken in `src/persistence/events.ts`
-- before the chain read + INSERT. Cross-tenant inserts run in parallel.
--
-- The hash itself is computed in application code (Node's `crypto.createHash`)
-- because Postgres' pgcrypto wraps SHA-256 but the canonical-JSON
-- normalization is easier to keep deterministic in TypeScript than in
-- a SQL function.

ALTER TABLE events
    ADD COLUMN prev_hash TEXT NULL,
    ADD COLUMN this_hash TEXT NOT NULL DEFAULT '';

-- Existing rows stay at this_hash='' / prev_hash=NULL (pre-chain era).
-- New writes will populate both columns.

-- Index for fast "latest event per tenant" lookup. Used by the chain-
-- extender to read the head before computing the next link. Partial
-- index excludes pre-chain rows so the lookup never sees them.
CREATE INDEX events_tenant_chain_head_idx
    ON events(tenant_id, occurred_at DESC, id DESC)
    WHERE this_hash <> '';

-- migrate:down

DROP INDEX IF EXISTS events_tenant_chain_head_idx;
ALTER TABLE events
    DROP COLUMN IF EXISTS prev_hash,
    DROP COLUMN IF EXISTS this_hash;
