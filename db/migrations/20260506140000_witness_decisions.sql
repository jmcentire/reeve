-- migrate:up

-- Canonical @stack/witness schema, mirrored into Reeve's database.
-- Reeve's pg-backed DecisionStore in src/observability/witness/store.ts
-- reads/writes this table.
--
-- This table is NOT tenant-scoped via RLS. Witness decisions cross
-- tenants (a single Reeve operator may approve actions for many
-- tenants over a session). Authority is via authorized_roles +
-- operator session, not RLS. The application role queries with
-- explicit operator-id filters.

CREATE TABLE IF NOT EXISTS witness_decisions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                text NOT NULL,
  input               jsonb NOT NULL,
  response_shape      jsonb NOT NULL,
  authorized_roles    text[] NOT NULL,
  surfaces            text[] NOT NULL,
  context_hash        text,
  requires_two_person boolean NOT NULL DEFAULT false,
  timeout_at          timestamptz NOT NULL,
  ack_at              timestamptz,
  ack_surface         text,
  ack_operator        text,
  fallback_fired_at   timestamptz,
  first_operator      text,
  first_at            timestamptz,
  first_rationale     text,
  first_answer        jsonb,
  second_operator     text,
  second_at           timestamptz,
  second_rationale    text,
  second_answer       jsonb,
  status              text NOT NULL DEFAULT 'open' CHECK (
    status IN ('open', 'approved', 'rejected', 'cancelled', 'timeout', 'context_changed')
  ),
  closed_reason       text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  closed_at           timestamptz
);

-- Hot path: list-open queries by authorized role and freshness.
CREATE INDEX IF NOT EXISTS witness_decisions_open_idx
  ON witness_decisions (status, timeout_at)
  WHERE status = 'open';

-- Audit / analytics: kind history.
CREATE INDEX IF NOT EXISTS witness_decisions_kind_idx
  ON witness_decisions (kind, created_at DESC);

-- Two-person partial: rows in 'awaiting-second' substate.
CREATE INDEX IF NOT EXISTS witness_decisions_awaiting_second_idx
  ON witness_decisions (kind, first_at DESC)
  WHERE status = 'open' AND first_operator IS NOT NULL;

-- migrate:down

DROP INDEX IF EXISTS witness_decisions_awaiting_second_idx;
DROP INDEX IF EXISTS witness_decisions_kind_idx;
DROP INDEX IF EXISTS witness_decisions_open_idx;
DROP TABLE IF EXISTS witness_decisions;
