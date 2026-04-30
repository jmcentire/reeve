-- migrate:up

-- Onboarding state for the v0.5 self-serve flow. Each row tracks one
-- tenant's progression through the eight onboarding steps documented in
-- docs/onboarding-flow-design.md. The Hono onboarding routes and the
-- onboarder agent both read/write this table; the operator can leave
-- mid-flow and resume from the same step on next visit.
--
-- Step semantics (mirrored in src/domain/types.ts OnboardingStep):
--   1 first_contact       — business name captured
--   2 services             — services list captured (raw + structured)
--   3 web_presence         — website scrape, current phone, business hours
--   4 inbox_calendar       — Gmail + Google Calendar OAuth
--   5 phone_number         — Telnyx number provisioned (or port-in started)
--   6 stripe               — Stripe Connect linked (KYC may be pending)
--   7 quickbooks           — optional; QBO ingest if connected, skipped otherwise
--   8 rehearsal            — first-conversation rehearsal + Phase 1 commitment
--
-- step_data is per-step JSONB. The shape is decided by the agent and
-- versioned by step (the v0.5 flow won't worry about migrating step_data
-- shapes — schema-on-read is fine for an evolving conversational flow).
--
-- One row per tenant. Inserted at tenant creation time (or first
-- onboarding visit), updated as steps progress. completed_at is set when
-- step 8 finishes — that's the "operator is in Phase 1" beat.

CREATE TABLE tenant_onboarding_state (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
    -- Highest step the operator has reached. Steps complete in order;
    -- this is the next step they should see when they resume.
    current_step    SMALLINT NOT NULL DEFAULT 1
                    CHECK (current_step BETWEEN 1 AND 8),
    -- JSONB keyed by step number ('1', '2', ..., '8'). Each value is a
    -- step-specific record: business name on step 1, services breakdown
    -- on step 2, OAuth credential refs on step 4, etc.
    step_data       JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- Per-step status. NULL means "not yet started"; non-NULL means
    -- "started but possibly not finished". completed_steps is a sorted
    -- list of step numbers that finished cleanly.
    completed_steps INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
    -- When step 8 finished and the tenant transitioned to active Phase 1.
    completed_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX tenant_onboarding_state_tenant_idx ON tenant_onboarding_state(tenant_id);
CREATE INDEX tenant_onboarding_state_incomplete_idx ON tenant_onboarding_state(tenant_id)
    WHERE completed_at IS NULL;

CREATE TRIGGER tenant_onboarding_state_set_updated_at
    BEFORE UPDATE ON tenant_onboarding_state
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE tenant_onboarding_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_onboarding_state FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_onboarding_state
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS tenant_onboarding_state;
