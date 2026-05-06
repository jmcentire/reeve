-- migrate:up

-- Track which events have been shipped to canonical Chronicler
-- (~/Code/chronicler) for cross-component story assembly. NULL means
-- not yet shipped; the chronicler-shipper cron picks unshipped rows
-- and POSTs them, then sets the timestamp.
--
-- Sentinel/Stigmergy/Apprentice may also consume this table later
-- via similar columns; for now, just chronicler.

ALTER TABLE events
  ADD COLUMN IF NOT EXISTS chronicler_shipped_at TIMESTAMPTZ NULL;

-- Partial index for the unshipped-event poller — only the small set
-- of recent unshipped rows is indexed, not the whole table history.
CREATE INDEX IF NOT EXISTS idx_events_chronicler_unshipped
  ON events (occurred_at)
  WHERE chronicler_shipped_at IS NULL;

-- migrate:down

DROP INDEX IF EXISTS idx_events_chronicler_unshipped;
ALTER TABLE events DROP COLUMN IF EXISTS chronicler_shipped_at;
