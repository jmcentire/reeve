-- migrate:up

-- External calendar events. Faithful copy of events from the operator's
-- connected calendar (currently Google Calendar). We store these
-- separately from `bookings` because:
--   1. Most events on first ingest don't have a known customer attendee —
--      bookings.customer_id is NOT NULL.
--   2. Bookings are reeve-authored; external events are imports for
--      visibility into the operator's existing schedule.
--   3. Cancellations should not erase history; this table is the
--      authoritative log of what the calendar looked like.
--
-- A separate projection (Sprint 4 part 1f / cross-channel dedup) maps
-- recognizable events to bookings.

CREATE TABLE external_calendar_events (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id            UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    external_vendor      TEXT NOT NULL,            -- 'google'
    external_calendar_id TEXT NOT NULL,            -- 'primary' or specific calendar id
    external_id          TEXT NOT NULL,            -- vendor's event id
    summary              TEXT,                     -- event title
    description          TEXT,
    location             TEXT,
    starts_at            TIMESTAMPTZ NOT NULL,
    ends_at              TIMESTAMPTZ NOT NULL,
    is_all_day           BOOLEAN NOT NULL DEFAULT false,
    organizer_email      CITEXT,
    attendee_emails      CITEXT[] NOT NULL DEFAULT '{}',
    status               TEXT NOT NULL DEFAULT 'confirmed'
                         CHECK (status IN ('confirmed', 'tentative', 'cancelled')),
    -- Vendor's update timestamp, used for cursor advancement and dedup.
    vendor_updated_at    TIMESTAMPTZ,
    -- Full vendor payload for audit / round-tripping. Trimmed at the
    -- adapter layer to drop fields we don't need.
    raw                  JSONB,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per (tenant, vendor, calendar, event). Re-poll updates in place.
CREATE UNIQUE INDEX external_calendar_events_external_unique
    ON external_calendar_events (tenant_id, external_vendor, external_calendar_id, external_id);

CREATE INDEX external_calendar_events_tenant_starts_idx
    ON external_calendar_events (tenant_id, starts_at);

-- GIN over attendee_emails so the projection step can find events by
-- attendee without a sequential scan.
CREATE INDEX external_calendar_events_attendees_idx
    ON external_calendar_events USING gin (attendee_emails);

CREATE TRIGGER external_calendar_events_set_updated_at BEFORE UPDATE ON external_calendar_events
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE external_calendar_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_calendar_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON external_calendar_events
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS external_calendar_events;
