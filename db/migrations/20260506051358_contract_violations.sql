-- migrate:up

-- Slice 4 of the production-stability roadmap (covenant). Sim-vetted V1.
--
-- Records every contract violation observed at runtime. Sliding-window
-- queries against this table drive the violation-budget enforcement
-- (action fires when count(*) in window > threshold).
--
-- Append-only. Pruned by a cron job after the longest-window threshold
-- to keep the table bounded (V1: prune older than 1 hour; budgets
-- typically use 5-min windows).

CREATE TABLE contract_violations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Stable contract id: e.g., 'reeve.baton.event.emit', 'reeve.web.bookings.create'.
  contract_id   text NOT NULL,
  -- Environment label at the time of violation (dev/test/staging/prod).
  -- Per-env policies and budgets read from this column.
  environment   text NOT NULL,
  -- 'in' = request-side validation; 'out' = response-side validation.
  direction     text NOT NULL CHECK (direction IN ('in', 'out')),
  -- The violation reason — typically the zod parse error path + msg.
  -- Bounded to keep storage manageable.
  reason        text NOT NULL,
  -- Optional tenant attribution if the violating call had tenant context.
  tenant_id     uuid REFERENCES tenants(id) ON DELETE SET NULL,
  -- Optional correlation id for joining to logs.
  correlation_id text,
  observed_at   timestamptz NOT NULL DEFAULT now()
);

-- Sliding-window query: "how many violations of contract C in env E in the last N minutes?"
CREATE INDEX contract_violations_window_idx
  ON contract_violations (contract_id, environment, observed_at DESC);

-- migrate:down

DROP INDEX IF EXISTS contract_violations_window_idx;
DROP TABLE IF EXISTS contract_violations;
