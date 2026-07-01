-- migrate:up

-- Baton's GET /taint endpoint drains an in-memory adapter buffer. Reeve must
-- record each received response durably before using it for a sliding-window
-- page decision; otherwise a process restart would erase the only evidence.
CREATE TABLE baton_taint_drains (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_url      text NOT NULL,
  reported_count  integer NOT NULL CHECK (reported_count >= 0),
  raw_response    jsonb NOT NULL,
  observed_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE baton_taint_violations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  drain_id        uuid NOT NULL REFERENCES baton_taint_drains(id) ON DELETE CASCADE,
  fingerprint     text NOT NULL,
  category        text NOT NULL,
  seed_node       text NOT NULL,
  observed_node   text NOT NULL,
  observed_in     text NOT NULL CHECK (observed_in IN ('request', 'response')),
  allowed_nodes   text[] NOT NULL,
  baton_timestamp text,
  trace_id        text,
  severity        text NOT NULL,
  raw_payload     jsonb NOT NULL,
  observed_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX baton_taint_violations_observed_at_idx
  ON baton_taint_violations (observed_at DESC);

-- migrate:down

DROP INDEX IF EXISTS baton_taint_violations_observed_at_idx;
DROP TABLE IF EXISTS baton_taint_violations;
DROP TABLE IF EXISTS baton_taint_drains;
