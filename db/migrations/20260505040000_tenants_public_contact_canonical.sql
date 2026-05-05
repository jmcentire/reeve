-- migrate:up

-- Hours + public contact info move to the canonical home (tenants),
-- away from tenant_public_profiles (which had been holding copies
-- that rotted whenever the operator changed something elsewhere).
--
-- Why: the public profile renders at /p/:slug for visitors and AI
-- agents. Until this migration, the row stored hours_text /
-- contact_email / contact_phone literally — meaning if the operator
-- updated their hours via any other surface, the public page kept
-- showing the stale value until they remembered to re-edit a
-- secondary editor they probably forgot existed.
--
-- After this migration: those three fields live on tenants. The
-- public-profile route JOINs tenants at request time. The edit form
-- keeps the same input fields but writes to tenants instead of to
-- tenant_public_profiles. tenant_public_profiles holds only the
-- page-specific authored content (slug, tagline, description,
-- services, faqs).
--
-- No backfill: tenant_public_profiles is brand new (deployed today
-- with slice #5) and zero operators have published yet — both
-- staging and prod have empty tables. A backfill UPDATE on tenants
-- would fail under the application-role's RLS policy anyway
-- (tenants requires app.current_tenant_id be set, and DDL migrations
-- run without tenant context). Defaults below cover every existing
-- tenant row: hours_text empty string, contact fields NULL. The
-- operator's first edit on /operator/settings/public-profile fills
-- them in.

ALTER TABLE tenants
    ADD COLUMN hours_text     TEXT NOT NULL DEFAULT '',
    ADD COLUMN contact_email  TEXT,
    ADD COLUMN contact_phone  TEXT;

ALTER TABLE tenant_public_profiles
    DROP COLUMN hours_text,
    DROP COLUMN contact_email,
    DROP COLUMN contact_phone;

-- migrate:down

ALTER TABLE tenant_public_profiles
    ADD COLUMN hours_text     TEXT NOT NULL DEFAULT '',
    ADD COLUMN contact_email  TEXT,
    ADD COLUMN contact_phone  TEXT;

ALTER TABLE tenants
    DROP COLUMN hours_text,
    DROP COLUMN contact_email,
    DROP COLUMN contact_phone;
