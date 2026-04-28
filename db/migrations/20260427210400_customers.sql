-- migrate:up

-- Customer record is the spine of all state per architecture.md. Identity is
-- one-to-many across phones, emails, and addresses (a customer may have
-- multiple of each). Phone is the most reliable identifier for telephony
-- channels; email for email channel. Cross-channel dedup logic lives in
-- src/domain/customer-dedup.ts and is exercised in Sprint 4 integration tests.

CREATE TABLE customers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    display_name    TEXT,                                -- best-known name; may be NULL initially
    notes           TEXT,                                -- free-form operator notes
    status          TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'archived', 'merged')),
    merged_into_id  UUID REFERENCES customers(id),       -- if status = 'merged', points at canonical record
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX customers_tenant_idx ON customers(tenant_id);
CREATE INDEX customers_display_name_trgm ON customers USING gin (display_name gin_trgm_ops);

CREATE TRIGGER customers_set_updated_at BEFORE UPDATE ON customers
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE customer_phones (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    customer_id     UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    phone_e164      TEXT NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{1,14}$'),
    label           TEXT,                                -- 'mobile', 'work', etc.
    verified_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, phone_e164)
);

CREATE INDEX customer_phones_customer_idx ON customer_phones(customer_id);
CREATE INDEX customer_phones_tenant_phone_idx ON customer_phones(tenant_id, phone_e164);

CREATE TABLE customer_emails (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    customer_id     UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    email           CITEXT NOT NULL,
    label           TEXT,
    verified_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, email)
);

CREATE INDEX customer_emails_customer_idx ON customer_emails(customer_id);
CREATE INDEX customer_emails_tenant_email_idx ON customer_emails(tenant_id, email);

CREATE TABLE customer_addresses (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    customer_id     UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    line1           TEXT NOT NULL,
    line2           TEXT,
    city            TEXT NOT NULL,
    region          TEXT NOT NULL,
    postal_code     TEXT NOT NULL,
    country         TEXT NOT NULL DEFAULT 'US',
    label           TEXT,                                -- 'home', 'business', etc.
    geo_lat         DOUBLE PRECISION,                    -- optional latitude
    geo_lng         DOUBLE PRECISION,                    -- optional longitude
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX customer_addresses_customer_idx ON customer_addresses(customer_id);

-- Row-level security on all customer tables.
DO $$
DECLARE
    t TEXT;
BEGIN
    FOR t IN SELECT unnest(ARRAY['customers', 'customer_phones', 'customer_emails', 'customer_addresses'])
    LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_current_tenant_id())', t);
    END LOOP;
END $$;

-- migrate:down

DROP TABLE IF EXISTS customer_addresses;
DROP TABLE IF EXISTS customer_emails;
DROP TABLE IF EXISTS customer_phones;
DROP TABLE IF EXISTS customers;
