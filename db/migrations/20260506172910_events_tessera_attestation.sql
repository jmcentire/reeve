-- migrate:up

-- Tessera attestation watermark. The tessera-exporter cron picks
-- batches of un-attested events, signs the batch's root hash with
-- Ed25519, writes the signed receipt to R2, then marks attested.
-- Mirrors the chronicler-shipper pattern.
--
-- Per the unified decision-event schema: this watermark is the
-- "attested" lifecycle stage signal. Events with NULL
-- tessera_attested_at are awaiting attestation; non-NULL means
-- the event is part of a signed batch.

ALTER TABLE events
  ADD COLUMN IF NOT EXISTS tessera_attested_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS tessera_batch_id UUID NULL;

-- Partial index for the unattested-event poller — only the small
-- set of recent unattested rows is indexed.
CREATE INDEX IF NOT EXISTS idx_events_tessera_unattested
  ON events (occurred_at)
  WHERE tessera_attested_at IS NULL;

-- Tessera receipts persisted locally for retry + audit. The
-- canonical artifact is the R2 object; this table is a read replica
-- for the GET /v1/attestations/latest endpoint and for the
-- chronicler-shipper-style retry loop.
CREATE TABLE IF NOT EXISTS tessera_receipts (
  batch_id            uuid PRIMARY KEY,
  tenant_id           uuid,        -- null for cluster-wide batches
  first_event_id      uuid NOT NULL,
  last_event_id       uuid NOT NULL,
  root_hash           text NOT NULL,
  prev_root_hash      text,        -- previous receipt's root_hash for chain
  signer_key_id       text NOT NULL,
  signature_b64       text NOT NULL,
  signed_at           timestamptz NOT NULL,
  r2_key              text,        -- where the canonical JSON receipt lives
  r2_uploaded_at      timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tessera_receipts_signed_at
  ON tessera_receipts (signed_at DESC);

-- migrate:down

DROP INDEX IF EXISTS idx_tessera_receipts_signed_at;
DROP TABLE IF EXISTS tessera_receipts;
DROP INDEX IF EXISTS idx_events_tessera_unattested;
ALTER TABLE events
  DROP COLUMN IF EXISTS tessera_attested_at,
  DROP COLUMN IF EXISTS tessera_batch_id;
