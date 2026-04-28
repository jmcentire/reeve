-- migrate:up

-- Generic ledger of "this external record from this source has been
-- imported into reeve, and here's the internal id we mapped it to."
-- The PK on (tenant_id, source, external_type, external_id) is the
-- idempotency key for every import: re-running the same import does
-- not duplicate, and a row's existence is enough to skip it.
--
-- The same shape covers customers, invoices, items, etc. across QBO,
-- Stripe, and future sources. internal_id points at whatever reeve
-- table the record landed in (customers.id for QBO customers,
-- bookings.id for QBO invoices once we map those, etc.).
--
-- Note: we deliberately do NOT add a foreign key from internal_id to
-- a specific table — internal_id is generic across resource types.
-- The integrity invariant is that internal_type + internal_id together
-- identify a row in reeve, but enforcing that statically would require
-- N FKs.

CREATE TABLE imported_external_records (
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    source          TEXT NOT NULL,            -- 'qbo' | 'stripe' | 'csv'
    external_type   TEXT NOT NULL,            -- 'customer' | 'invoice' | 'item' | ...
    external_id     TEXT NOT NULL,            -- vendor's id for the record
    internal_type   TEXT NOT NULL,            -- 'customer' | 'booking' | ...
    internal_id     UUID NOT NULL,            -- reeve table primary key
    imported_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Optional payload snapshot from the source for audit. Trimmed by
    -- the importer to avoid dragging huge invoice line-item arrays.
    raw             JSONB,
    PRIMARY KEY (tenant_id, source, external_type, external_id)
);

CREATE INDEX imported_external_records_internal_idx
    ON imported_external_records (tenant_id, internal_type, internal_id);

ALTER TABLE imported_external_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE imported_external_records FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imported_external_records
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS imported_external_records;
