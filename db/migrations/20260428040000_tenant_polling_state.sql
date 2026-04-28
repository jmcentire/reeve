-- migrate:up

-- Per-tenant polling cursors for inbound channels (Gmail, Calendar,
-- and later: Twilio inbound history if/when telephony lands). The
-- cursor format is opaque per vendor; the polling job round-trips it.

CREATE TABLE tenant_polling_state (
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    vendor          TEXT NOT NULL,                    -- 'google', 'intuit', etc.
    channel         TEXT NOT NULL,                    -- 'gmail_inbound', 'calendar', etc.
    cursor          TEXT,
    last_polled_at  TIMESTAMPTZ,
    last_error      TEXT,
    last_error_at   TIMESTAMPTZ,
    consecutive_errors INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, vendor, channel)
);

CREATE TRIGGER tenant_polling_state_set_updated_at BEFORE UPDATE ON tenant_polling_state
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE tenant_polling_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_polling_state FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_polling_state USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS tenant_polling_state;
