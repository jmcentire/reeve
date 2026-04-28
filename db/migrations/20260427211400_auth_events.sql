-- migrate:up

-- auth_events is the append-only audit log for authentication actions that
-- may occur outside any tenant context (signup, login attempts to unknown
-- emails, magic-link issuance to unverified addresses). Once a tenant
-- context is known, subsequent events go to the regular `events` table.
--
-- This separation keeps the regular events table strictly tenant-scoped
-- (NOT NULL tenant_id, RLS enforced) while still capturing the auth-flow
-- audit trail required for SOC2 / ISO 27001 attestation.
--
-- Append-only via the same trigger function as events. No RLS — accessed
-- only via the privileged auth pool.

CREATE TABLE auth_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_type      TEXT NOT NULL,
    actor           TEXT NOT NULL,                                       -- 'system' | 'anonymous' | 'email:<address>' | 'operator:<id>'
    email           CITEXT,                                              -- email involved (NULL when not applicable)
    operator_id     UUID REFERENCES operators(id),                       -- NULL until operator is known
    tenant_id       UUID REFERENCES tenants(id),                         -- NULL until tenant is known
    correlation_id  UUID,
    ip_address      INET,
    user_agent      TEXT,
    -- Payload is structured per event_type. NEVER include tokens or
    -- credentials in payload — this table is for audit, not for replay.
    payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX auth_events_email_idx ON auth_events(email, occurred_at DESC)
    WHERE email IS NOT NULL;
CREATE INDEX auth_events_operator_idx ON auth_events(operator_id, occurred_at DESC)
    WHERE operator_id IS NOT NULL;
CREATE INDEX auth_events_event_type_idx ON auth_events(event_type, occurred_at DESC);
CREATE INDEX auth_events_correlation_idx ON auth_events(correlation_id)
    WHERE correlation_id IS NOT NULL;

CREATE TRIGGER auth_events_no_update BEFORE UPDATE ON auth_events
    FOR EACH STATEMENT EXECUTE FUNCTION events_append_only();
CREATE TRIGGER auth_events_no_delete BEFORE DELETE ON auth_events
    FOR EACH STATEMENT EXECUTE FUNCTION events_append_only();
CREATE TRIGGER auth_events_no_truncate BEFORE TRUNCATE ON auth_events
    FOR EACH STATEMENT EXECUTE FUNCTION events_append_only();

-- migrate:down

DROP TABLE IF EXISTS auth_events;
