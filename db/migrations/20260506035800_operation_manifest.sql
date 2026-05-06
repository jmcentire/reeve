-- migrate:up

-- Operation manifest. Slice 2.5 of the production-stability roadmap.
-- Records intent + completion of operations that span an external
-- side-effect AND a local commit, so a reconciler (or the next
-- instance's startup path) can decide retry / reconcile / quarantine.
--
-- Per-instance scoped: each instance writes its own rows; reconciliation
-- spans all instances. Sim-vetted design (kindex 4507ac16a8f5).
--
-- NOT tenant-scoped: operation tracking is an instance-level concern,
-- and recovery may span tenants (a single op can touch multiple).

CREATE TABLE operation_manifest (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Instance that wrote intent. Provenance only — does NOT control mutation
  -- (current_owner does that).
  instance_id  text NOT NULL,
  -- Stable id of the operation; doubles as the idempotency key for
  -- external side-effects. Vendors that respect Idempotency-Key headers
  -- (Stripe, SendGrid, etc.) MUST be passed this value.
  op_id        text NOT NULL,
  -- Kind selects the registered recovery strategy at reconciliation time
  -- (e.g., 'stripe.charges.create', 'sendgrid.messages.send').
  op_kind      text NOT NULL,
  -- Whatever the op needs to retry/reconcile (customer id, amount, etc).
  -- Recovery handlers know how to interpret this per op_kind.
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Lifecycle:
  --   intent     — reserved for callers that want a "we plan to do this
  --                but haven't started" stage. V1 callers don't use it;
  --                they go straight to in_flight.
  --   in_flight  — execute() is running (or was when the row was last
  --                touched).
  --   done       — execute() returned without throwing; safe to skip.
  --   failed     — execute() threw and the op is NOT recoverable
  --                (caller decided no retry).
  --   quarantined — recovery couldn't determine; needs human review.
  status       text NOT NULL CHECK (status IN ('intent', 'in_flight', 'done', 'failed', 'quarantined')),
  -- The CURRENT mutator. Only the actor whose id matches this column is
  -- allowed to transition the row to a terminal state. Set at INSERT
  -- (recordOperation) or by claimStaleForReconcile (reconciler).
  -- Unsetting on terminal transitions is fine; the constraint is "an
  -- in-flight row has exactly one current_owner who can mark it done."
  current_owner text,
  -- Tenant (optional). When set, the operation's side-effects belong to
  -- that tenant. Reconciliation can scope by tenant if a tenant's data
  -- is being held (e.g., GDPR delete).
  tenant_id    uuid REFERENCES tenants(id) ON DELETE RESTRICT,
  -- Timing. updated_at is touched on every status change.
  started_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  -- The last error message, if status='failed' or 'quarantined'.
  last_error   text
);

-- Reconciliation queries on the (status, updated_at) hot path: "find
-- in_flight rows older than 5 minutes". Index supports that scan.
CREATE INDEX operation_manifest_reconcile_idx
  ON operation_manifest (status, updated_at)
  WHERE status IN ('intent', 'in_flight');

-- Per-instance lookup for "what's still in_flight on this host?" during
-- shutdown drain.
CREATE INDEX operation_manifest_instance_idx
  ON operation_manifest (instance_id, status)
  WHERE status IN ('intent', 'in_flight');

-- Per op_id uniqueness on the active path: a given op shouldn't have
-- two intent/in_flight rows simultaneously. Done rows can repeat (a
-- retried op in a fresh manifest entry would have the same op_id).
CREATE UNIQUE INDEX operation_manifest_active_op_idx
  ON operation_manifest (op_id)
  WHERE status IN ('intent', 'in_flight');

-- migrate:down

DROP INDEX IF EXISTS operation_manifest_active_op_idx;
DROP INDEX IF EXISTS operation_manifest_instance_idx;
DROP INDEX IF EXISTS operation_manifest_reconcile_idx;
DROP TABLE IF EXISTS operation_manifest;
