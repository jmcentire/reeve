-- migrate:up

-- The events table remains append-only for canonical event content. The
-- cross-stack pollers need to record delivery/attestation watermarks after
-- append; permit only those columns to change.

CREATE OR REPLACE FUNCTION events_allow_watermark_update() RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'UPDATE'
       AND NEW.id IS NOT DISTINCT FROM OLD.id
       AND NEW.tenant_id IS NOT DISTINCT FROM OLD.tenant_id
       AND NEW.event_type IS NOT DISTINCT FROM OLD.event_type
       AND NEW.actor IS NOT DISTINCT FROM OLD.actor
       AND NEW.correlation_id IS NOT DISTINCT FROM OLD.correlation_id
       AND NEW.payload IS NOT DISTINCT FROM OLD.payload
       AND NEW.occurred_at IS NOT DISTINCT FROM OLD.occurred_at
       AND NEW.prev_hash IS NOT DISTINCT FROM OLD.prev_hash
       AND NEW.this_hash IS NOT DISTINCT FROM OLD.this_hash THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'events table is append-only; only shipment and attestation watermark updates are allowed'
        USING ERRCODE = 'P0001';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS events_no_update ON events;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
    FOR EACH ROW EXECUTE FUNCTION events_allow_watermark_update();

-- migrate:down

DROP TRIGGER IF EXISTS events_no_update ON events;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
    FOR EACH STATEMENT EXECUTE FUNCTION events_append_only();

DROP FUNCTION IF EXISTS events_allow_watermark_update();
