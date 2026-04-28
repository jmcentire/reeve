-- migrate:up

-- External invoices. Faithful copy of invoices imported from a vendor
-- (QBO today; Stripe + others later). Stored separately from any
-- reeve-authored billing flow because:
--   1. Most v0 invoices come from QBO and predate reeve. They're
--      historical pricing data that the pricing-model agent learns from.
--   2. The customer link may be missing on first ingest if the QBO
--      customer hasn't been imported yet (or if it has no email).
--   3. Cancelled / voided invoices should not erase history; this
--      table is the authoritative log of what the vendor showed.
--
-- Currency stored as integer cents to avoid floating-point drift in
-- pricing-model math. The vendor provides decimals; the importer
-- multiplies by 100 at parse time.

CREATE TABLE external_invoices (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id            UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    external_vendor      TEXT NOT NULL,                          -- 'qbo' | 'stripe'
    external_id          TEXT NOT NULL,                          -- vendor's invoice id
    -- The customer-facing invoice number (QBO DocNumber). Distinct from
    -- external_id (which is the vendor's internal record id).
    doc_number           TEXT,
    -- The reeve customer this invoice belongs to. Nullable: a QBO
    -- customer that hasn't been imported yet leaves this null and the
    -- pricing-model code skips it until the customer mapping arrives.
    customer_id          UUID REFERENCES customers(id) ON DELETE SET NULL,
    -- Vendor's identifier for the customer, even when we don't have a
    -- reeve customer yet. Lets a later pass back-fill customer_id
    -- without re-importing the invoice.
    external_customer_id TEXT,
    txn_date             DATE,
    due_date             DATE,
    total_cents          BIGINT NOT NULL,
    balance_cents        BIGINT NOT NULL DEFAULT 0,
    status               TEXT NOT NULL DEFAULT 'unknown'
                         CHECK (status IN ('paid', 'partial', 'unpaid', 'void', 'unknown')),
    vendor_updated_at    TIMESTAMPTZ,
    raw                  JSONB,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX external_invoices_external_unique
    ON external_invoices (tenant_id, external_vendor, external_id);

CREATE INDEX external_invoices_customer_idx
    ON external_invoices (tenant_id, customer_id) WHERE customer_id IS NOT NULL;

CREATE INDEX external_invoices_external_customer_idx
    ON external_invoices (tenant_id, external_vendor, external_customer_id)
    WHERE external_customer_id IS NOT NULL;

CREATE INDEX external_invoices_tenant_txn_idx
    ON external_invoices (tenant_id, txn_date DESC);

CREATE TRIGGER external_invoices_set_updated_at BEFORE UPDATE ON external_invoices
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE external_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON external_invoices
    USING (tenant_id = app_current_tenant_id());

-- External invoice lines. One row per billable line on an invoice.
-- Carries the raw item id + name + quantity + unit price so the
-- pricing-model agent (Sprint 7d) can learn "Bob's plumbing charges
-- $150/hr for service X" without us having to map QBO items to a
-- reeve services table day one.
--
-- tenant_id is denormalized for RLS — joining through invoice_id every
-- time is unnecessary overhead and mirrors what we did with messages.

CREATE TABLE external_invoice_lines (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id            UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    invoice_id           UUID NOT NULL REFERENCES external_invoices(id) ON DELETE CASCADE,
    line_number          INTEGER NOT NULL,                       -- QBO Line.LineNum (1-indexed)
    external_item_id     TEXT,                                   -- QBO ItemRef.value
    external_item_name   TEXT,                                   -- QBO ItemRef.Name (denormalized for fast pricing-model queries)
    description          TEXT,
    quantity             NUMERIC(20, 6),                          -- QBO Qty (decimal)
    unit_price_cents     BIGINT,
    amount_cents         BIGINT NOT NULL,
    service_date         DATE,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX external_invoice_lines_invoice_line_unique
    ON external_invoice_lines (invoice_id, line_number);

CREATE INDEX external_invoice_lines_tenant_item_idx
    ON external_invoice_lines (tenant_id, external_item_name)
    WHERE external_item_name IS NOT NULL;

ALTER TABLE external_invoice_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_invoice_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON external_invoice_lines
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS external_invoice_lines;
DROP TABLE IF EXISTS external_invoices;
