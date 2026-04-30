-- migrate:up

-- Multi-user-per-tenant model. Adds role + skill_profile to operators
-- so a single tenant can have a master / journeyman / apprentice
-- structure (or owner / tech / bookkeeper, depending on the operation
-- shape). Authority decisions (which actions the operator can propose,
-- which review-queue entries they see) gate on `role`. Skill-job
-- routing (Logistics agent, future) reads `skill_profile`.
--
-- Roles (string enum, validated via CHECK):
--   owner      — full authority. Proposes policies. Sees everything.
--   journeyman — independent technician. Proposes work actions; cannot
--                propose policy changes. Sees their own queue +
--                operations-related queue items.
--   apprentice — supervised technician. Proposed actions queue at a
--                higher review class than the same action by a
--                journeyman. Visibility limited to their own jobs.
--   bookkeeper — financial-operations only. Sees collections, invoices,
--                payment reconciliation. Does not see customer
--                messages or scheduling.
--   read_only  — view-only access. Sees everything visible to owner
--                but proposes nothing. Useful for outside accountants
--                or compliance reviewers.
--
-- Skill profile shape (jsonb, validated by application code):
--   {
--     "certifications": ["master_plumber_OR", "backflow_tester"],
--     "job_categories": ["drain", "water_heater", "rough_in"],
--     "daily_capacity_hours": 8,
--     "preferred_windows": [{"start": "08:00", "end": "17:00"}],
--     "service_radius_miles": 25
--   }
--
-- Defaults: existing operators (single-operator tenants) become 'owner'
-- with NULL skill_profile. The application interprets NULL skill_profile
-- as "no constraints" — they take any job, any time, any place.

ALTER TABLE operators
    ADD COLUMN role TEXT NOT NULL DEFAULT 'owner'
        CHECK (role IN ('owner', 'journeyman', 'apprentice', 'bookkeeper', 'read_only'));

ALTER TABLE operators
    ADD COLUMN skill_profile JSONB;

-- Track who invited a non-owner operator. Owners are bootstrapped via
-- the onboarding flow; everyone else arrives via an invite from an
-- existing operator. NULL means bootstrap (the first operator on a
-- tenant) — every other row should have a value.
ALTER TABLE operators
    ADD COLUMN invited_by UUID REFERENCES operators(id) ON DELETE SET NULL;

ALTER TABLE operators
    ADD COLUMN invited_at TIMESTAMPTZ;

ALTER TABLE operators
    ADD COLUMN joined_at TIMESTAMPTZ;

-- Note: existing rows leave joined_at NULL. Application code interprets
-- NULL joined_at on a non-NULL operator as "bootstrap operator, joined
-- at the same time as created_at" — the migration cannot UPDATE them
-- because the migration role does not have tenant context (operators
-- has FORCE RLS), and providing tenant context per-row at migration
-- time is more complex than the value of the backfill warrants.

-- Owner-uniqueness invariant: every tenant has exactly one operator
-- with role = 'owner'. Enforced via a partial unique index. New
-- operators default to 'owner' for backwards compatibility, so this
-- index won't be violated by existing data — every existing tenant
-- has exactly one operator (single-operator-per-tenant was the prior
-- invariant).
CREATE UNIQUE INDEX operators_one_owner_per_tenant
    ON operators(tenant_id) WHERE role = 'owner';

-- Index on (tenant_id, role) for review-queue role-filter queries.
CREATE INDEX operators_tenant_role_idx ON operators(tenant_id, role);

-- migrate:down

DROP INDEX IF EXISTS operators_tenant_role_idx;
DROP INDEX IF EXISTS operators_one_owner_per_tenant;
ALTER TABLE operators DROP COLUMN IF EXISTS joined_at;
ALTER TABLE operators DROP COLUMN IF EXISTS invited_at;
ALTER TABLE operators DROP COLUMN IF EXISTS invited_by;
ALTER TABLE operators DROP COLUMN IF EXISTS skill_profile;
ALTER TABLE operators DROP COLUMN IF EXISTS role;
