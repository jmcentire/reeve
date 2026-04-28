-- migrate:up

-- Cross-channel dedup join: a calendar event's attendees, when their
-- email matches a known customer, link here. Same human reaching the
-- operator by email AND appearing as a calendar attendee resolves to
-- one customer in the timeline.
--
-- The link is many-to-many: one event can have multiple customer
-- attendees, and one customer can be on many events. The PK is
-- (event_id, customer_id) so re-ingestion is idempotent.

CREATE TABLE external_calendar_event_customers (
    event_id    UUID NOT NULL REFERENCES external_calendar_events(id) ON DELETE CASCADE,
    customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (event_id, customer_id)
);

CREATE INDEX external_calendar_event_customers_customer_idx
    ON external_calendar_event_customers (tenant_id, customer_id);

ALTER TABLE external_calendar_event_customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_calendar_event_customers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON external_calendar_event_customers
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS external_calendar_event_customers;
