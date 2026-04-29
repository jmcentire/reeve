-- migrate:up

-- External invoice header versioning. external_invoices is mutable —
-- it carries the current state — but every material change appends a
-- closed-snapshot row to external_invoice_header_versions before the
-- update lands. The mutable-current + audit-history split is cleaner
-- here than in-table bitemporal versioning because invoice lines FK
-- on external_invoices.id, and a true bitemporal header would require
-- decoupling lines from the header's UUID identity.
--
-- This is the same pattern the events table follows, just applied to
-- imported business data instead of operational events.

CREATE TABLE external_invoice_header_versions (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    invoice_id           UUID NOT NULL REFERENCES external_invoices(id) ON DELETE CASCADE,
    tenant_id            UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- Snapshot of the columns that materially change on the header.
    doc_number           TEXT,
    customer_id          UUID,
    external_customer_id TEXT,
    txn_date             DATE,
    due_date             DATE,
    total_cents          BIGINT NOT NULL,
    balance_cents        BIGINT NOT NULL,
    status               TEXT NOT NULL,
    vendor_updated_at    TIMESTAMPTZ,
    raw                  JSONB,
    -- Window during which this snapshot was the "current" state.
    valid_from           TIMESTAMPTZ NOT NULL,
    valid_until          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX external_invoice_header_versions_invoice_idx
    ON external_invoice_header_versions (invoice_id, valid_from DESC);

CREATE INDEX external_invoice_header_versions_tenant_idx
    ON external_invoice_header_versions (tenant_id, valid_from DESC);

ALTER TABLE external_invoice_header_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_invoice_header_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON external_invoice_header_versions
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS external_invoice_header_versions;
