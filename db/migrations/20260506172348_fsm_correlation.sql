-- migrate:up

-- FSM (Field Service Management) integration correlation. Reeve's
-- bookings + customers stay the source of truth for the operator
-- relationship; FSM (Housecall Pro / Jobber) holds the dispatch +
-- work-order state. These tables map between them.
--
-- Per-tenant, RLS-scoped. The fsm_customer_id and fsm_job_id are
-- vendor-specific opaque strings.

-- Customer correlation: Reeve customer ↔ FSM customer.
CREATE TABLE IF NOT EXISTS fsm_customers (
  reeve_customer_id   uuid NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  tenant_id           uuid NOT NULL,
  fsm_provider        text NOT NULL CHECK (fsm_provider IN ('housecallpro', 'jobber')),
  fsm_customer_id     text NOT NULL,
  last_synced_at      timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, fsm_provider, fsm_customer_id)
);

CREATE INDEX IF NOT EXISTS idx_fsm_customers_reeve
  ON fsm_customers (tenant_id, reeve_customer_id);

ALTER TABLE fsm_customers ENABLE ROW LEVEL SECURITY;

CREATE POLICY fsm_customers_tenant_isolation ON fsm_customers
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

-- Job correlation: Reeve booking ↔ FSM job.
CREATE TABLE IF NOT EXISTS fsm_jobs (
  reeve_booking_id    uuid REFERENCES bookings(id) ON DELETE SET NULL,
  tenant_id           uuid NOT NULL,
  fsm_provider        text NOT NULL CHECK (fsm_provider IN ('housecallpro', 'jobber')),
  fsm_job_id          text NOT NULL,
  last_synced_at      timestamptz,
  sync_status         text NOT NULL DEFAULT 'pending' CHECK (
    sync_status IN ('pending', 'synced', 'failed', 'reconciled')
  ),
  last_status         text, -- Reeve-canonical JobStatus from the most recent sync
  last_sync_error     text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, fsm_provider, fsm_job_id)
);

CREATE INDEX IF NOT EXISTS idx_fsm_jobs_reeve_booking
  ON fsm_jobs (tenant_id, reeve_booking_id) WHERE reeve_booking_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fsm_jobs_pending_sync
  ON fsm_jobs (tenant_id, created_at) WHERE sync_status IN ('pending', 'failed');

ALTER TABLE fsm_jobs ENABLE ROW LEVEL SECURITY;

CREATE POLICY fsm_jobs_tenant_isolation ON fsm_jobs
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

-- FSM connection (per-tenant). Tracks which FSM provider is wired
-- and an opaque marker so we know to route booking-sync hooks. The
-- credentials themselves live in Signet vault (encrypted at rest).
CREATE TABLE IF NOT EXISTS fsm_connections (
  tenant_id           uuid PRIMARY KEY,
  fsm_provider        text NOT NULL CHECK (fsm_provider IN ('housecallpro', 'jobber')),
  auth_mode           text NOT NULL CHECK (auth_mode IN ('api_key', 'oauth_bearer')),
  webhook_secret_hint text, -- last 8 chars only, for display
  connected_by        uuid, -- operator who connected
  connected_at        timestamptz NOT NULL DEFAULT now(),
  disconnected_at     timestamptz,
  active              boolean NOT NULL DEFAULT true
);

ALTER TABLE fsm_connections ENABLE ROW LEVEL SECURITY;

CREATE POLICY fsm_connections_tenant_isolation ON fsm_connections
  USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

-- migrate:down

DROP TABLE IF EXISTS fsm_connections;
DROP TABLE IF EXISTS fsm_jobs;
DROP TABLE IF EXISTS fsm_customers;
