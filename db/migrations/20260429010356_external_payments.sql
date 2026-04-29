-- migrate:up

-- External payments. Faithful copy of payments imported from a vendor
-- (Stripe today; future expansions could include Square or direct
-- ACH). Versioned from day one with bitemporal columns, per the
-- additive-only directive: each material change to a payment record
-- closes the current row (valid_until=now()) and inserts a new
-- version. The current view of a payment is the row with
-- valid_until IS NULL.
--
-- Currency stored as integer cents (Stripe already gives us cents, so
-- there's no decimal-to-int conversion at parse time — but we adopt
-- the same convention as external_invoices for consistency).

CREATE TABLE external_payments (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id                UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    external_vendor          TEXT NOT NULL,                 -- 'stripe'
    external_id              TEXT NOT NULL,                 -- 'ch_xxx' or 'pi_xxx'
    -- Connected reeve customer (filled when imported_external_records
    -- has a (vendor, customer, external_customer_id) mapping).
    -- Nullable + back-fillable, mirroring external_invoices.
    customer_id              UUID REFERENCES customers(id) ON DELETE SET NULL,
    external_customer_id     TEXT,                          -- 'cus_xxx'
    amount_cents             BIGINT NOT NULL,
    -- Stripe currency codes are lowercase ISO-4217 (usd, eur, etc.).
    currency                 TEXT NOT NULL,
    status                   TEXT NOT NULL
                             CHECK (status IN (
                               'succeeded', 'pending', 'failed',
                               'refunded', 'partially_refunded',
                               'canceled', 'unknown'
                             )),
    description              TEXT,
    occurred_at              TIMESTAMPTZ NOT NULL,
    refunded_amount_cents    BIGINT NOT NULL DEFAULT 0,
    raw                      JSONB,
    -- Bitemporal versioning. valid_until IS NULL → current row.
    valid_from               TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_until              TIMESTAMPTZ,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One current row per (tenant, vendor, external_id). Closed versions
-- coexist with the same composite key.
CREATE UNIQUE INDEX external_payments_external_current_unique
    ON external_payments (tenant_id, external_vendor, external_id)
    WHERE valid_until IS NULL;

-- Per-customer payment history (the pricing-model agent's read path).
CREATE INDEX external_payments_customer_idx
    ON external_payments (tenant_id, customer_id, occurred_at DESC)
    WHERE valid_until IS NULL AND customer_id IS NOT NULL;

-- External-customer back-fill index, parallel to invoices.
CREATE INDEX external_payments_external_customer_idx
    ON external_payments (tenant_id, external_vendor, external_customer_id)
    WHERE valid_until IS NULL AND external_customer_id IS NOT NULL;

-- Validity-range index for point-in-time history queries.
CREATE INDEX external_payments_validity_idx
    ON external_payments (tenant_id, external_vendor, external_id, valid_from DESC);

ALTER TABLE external_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_payments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON external_payments
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS external_payments;
