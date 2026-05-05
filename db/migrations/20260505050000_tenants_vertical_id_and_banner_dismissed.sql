-- migrate:up

-- Two additive columns supporting vertical-template seeding (a
-- follow-up to slice #5):
--
--   tenants.vertical_id — operator's chosen archetype, snake_case
--   id matching src/domain/vertical-catalog.ts. NULL until the
--   onboarder records it (step 2). Application layer validates
--   against the catalog; we deliberately omit a DB CHECK enum
--   because the catalog is mutable code and dual-source-of-truth
--   would churn. Unknown ids at read time fall back to
--   general_services semantics — a logged + ticketed outcome,
--   not a silent one.
--
--   tenant_public_profiles.onboarding_banner_dismissed — explicit
--   flag rather than the original "byte-equal-to-default-seed?"
--   logic. The simulacrum flagged the original logic as fragile:
--   an operator edits a field, reverts to default, and the
--   banner flickers back; whether services-edited-but-tagline-not
--   should hide the banner is ambiguous. This boolean replaces
--   the inference. Banner shows iff this is FALSE; first explicit
--   save flips it true; an explicit dismiss button does too.

ALTER TABLE tenants
    ADD COLUMN vertical_id TEXT;

COMMENT ON COLUMN tenants.vertical_id IS
    'Snake_case vertical archetype id from src/domain/vertical-catalog.ts.
     NULL until the operator picks one (typically during onboarding step 2).';

ALTER TABLE tenant_public_profiles
    ADD COLUMN onboarding_banner_dismissed BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN tenant_public_profiles.onboarding_banner_dismissed IS
    'TRUE once the "drafted from your vertical" banner has been dismissed
     (close button or first save).';

-- migrate:down
ALTER TABLE tenant_public_profiles DROP COLUMN onboarding_banner_dismissed;
ALTER TABLE tenants DROP COLUMN vertical_id;
