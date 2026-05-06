-- migrate:up

-- Slice 6.5 of the production-stability roadmap. Sub-threshold trace
-- sampling: 1% of requests captured for forensic queries.
--
-- One row per sampled request. Entries (every aegis call, every
-- fallback, every timing) stored as a JSON array on the row to keep
-- write rate at one INSERT per request, not one per call.

CREATE TABLE trace_samples (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Optional request scope. NULL when the trace is unattributed
  -- (e.g., a cron-triggered op).
  tenant_id     uuid REFERENCES tenants(id) ON DELETE SET NULL,
  -- Top-level op identifier (matches aegis tag op or HTTP route).
  op            text NOT NULL,
  -- Per-request correlation id from the structured-log middleware.
  correlation_id text,
  -- Final outcome of the trace ('ok' / 'error' / 'partial' — caller
  -- decides). Indexed for forensic filtering.
  outcome       text NOT NULL,
  -- Aggregate request elapsed time in ms.
  elapsed_ms    integer NOT NULL,
  -- Array of TraceEntry { component, op, elapsedMs, outcome, ... }.
  entries       jsonb NOT NULL DEFAULT '[]'::jsonb,
  started_at    timestamptz NOT NULL,
  ended_at      timestamptz NOT NULL DEFAULT now()
);

-- Forensic queries: "show me all sampled traces for tenant X in the
-- last hour where outcome=error".
CREATE INDEX trace_samples_tenant_time_idx
  ON trace_samples (tenant_id, ended_at DESC);
CREATE INDEX trace_samples_op_outcome_idx
  ON trace_samples (op, outcome, ended_at DESC);

-- migrate:down

DROP INDEX IF EXISTS trace_samples_op_outcome_idx;
DROP INDEX IF EXISTS trace_samples_tenant_time_idx;
DROP TABLE IF EXISTS trace_samples;
