-- migrate:up

-- Slice 0.5 of the production-stability roadmap: degraded-mode state
-- machine. Sim-vetted V1 design.
--
-- Two tables:
--
-- component_health — per-observation, append-only. Each call site
-- (Baton emit failure path, Tessera append failure path, etc.) writes a
-- row when it observes a state change. Aggregator reads the LATEST
-- observation per (instance_id, component) to derive the system mode.
--
-- system_mode — singleton (one row, id='current'). Aggregator writes
-- here every 10s. All instances read from here on every request (cached
-- ~5s in-process). Includes derived_at so callers can detect staleness
-- and fail-closed.

CREATE TABLE component_health (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  instance_id   text NOT NULL,
  -- Which stack component the observation is about. Free-form so
  -- downstream slices can register new components without a migration.
  component     text NOT NULL,
  -- Free-form state per component. The aggregator interprets these
  -- against its known set; unknown values are treated as 'unhealthy'
  -- (fail-closed).
  state         text NOT NULL,
  -- Optional human-readable cause (error message, latency observed).
  detail        text,
  observed_at   timestamptz NOT NULL DEFAULT now()
);

-- Aggregator query: "latest observation per (instance, component)".
CREATE INDEX component_health_recent_idx
  ON component_health (component, instance_id, observed_at DESC);

-- Forensic query: "recent observations across all instances for one component".
CREATE INDEX component_health_component_time_idx
  ON component_health (component, observed_at DESC);

CREATE TABLE system_mode (
  -- Hard singleton. id is always 'current'.
  id           text PRIMARY KEY DEFAULT 'current' CHECK (id = 'current'),
  -- Derived DegradedMode value:
  --   'safe' | 'baton-paused' | 'audit-degraded' |
  --   'classification-fail-closed' | 'manual-only' | 'emergency-readonly'
  mode         text NOT NULL,
  -- Snapshot of StackState at derivation time. Forensic only.
  stack_state  jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- When the aggregator last produced this row. Callers fail-closed if
  -- the current row is older than threshold (60s default).
  derived_at   timestamptz NOT NULL DEFAULT now(),
  -- Aggregator instance id (forensic).
  derived_by   text NOT NULL
);

-- Seed the singleton in 'manual-only' at install time. Sim-vetted:
-- fail-closed at init so deploys hitting the gate before the first
-- aggregator run are blocked. The first aggregator run (within seconds
-- of boot) upgrades to 'safe' if all observed components are healthy.
INSERT INTO system_mode (id, mode, derived_by)
VALUES ('current', 'manual-only', 'install-fail-closed');

-- migrate:down

DROP TABLE IF EXISTS system_mode;
DROP INDEX IF EXISTS component_health_component_time_idx;
DROP INDEX IF EXISTS component_health_recent_idx;
DROP TABLE IF EXISTS component_health;
