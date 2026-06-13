-- migrate:up

-- Outbound recovery hardening:
-- - `unknown_outcome` is distinct from `failed`: after dispatch is attempted,
--   a local error or ambiguous vendor error cannot safely auto-retry.
-- - `dispatch_attempted_at` is the durable write-ahead marker set immediately
--   before an irreversible side effect.
-- - quarantined manifest rows remain claim-blocking until a human resolves
--   them, so the next scheduler tick cannot re-dispatch the same op.

ALTER TABLE actions
  DROP CONSTRAINT actions_disposition_check;

ALTER TABLE actions
  ADD CONSTRAINT actions_disposition_check
    CHECK (
      disposition IN (
        'pending',
        'approved',
        'edited',
        'rejected',
        'shipped_auto',
        'failed',
        'unknown_outcome'
      )
    );

ALTER TABLE operation_manifest
  ADD COLUMN dispatch_attempted_at timestamptz;

DROP INDEX IF EXISTS operation_manifest_active_op_idx;

CREATE UNIQUE INDEX operation_manifest_active_op_idx
  ON operation_manifest (op_id)
  WHERE status IN ('intent', 'in_flight', 'quarantined');

-- migrate:down

DROP INDEX IF EXISTS operation_manifest_active_op_idx;

CREATE UNIQUE INDEX operation_manifest_active_op_idx
  ON operation_manifest (op_id)
  WHERE status IN ('intent', 'in_flight');

ALTER TABLE operation_manifest
  DROP COLUMN IF EXISTS dispatch_attempted_at;

ALTER TABLE actions
  DROP CONSTRAINT actions_disposition_check;

ALTER TABLE actions
  ADD CONSTRAINT actions_disposition_check
    CHECK (disposition IN ('pending', 'approved', 'edited', 'rejected', 'shipped_auto', 'failed'));
