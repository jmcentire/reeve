-- migrate:up

-- Per-tenant receptionist voice profile selector. The profile shapes
-- the receptionist's drafting register: salutation conventions, length,
-- formality, sign-off patterns. Definition lives in
-- `src/agents/voice-profiles.ts` (VOICE_PROFILES).
--
-- Four canonical profiles:
--   'warm_professional'    — default. Most service businesses.
--   'direct_transactional' — high-volume verticals (locksmiths, towing).
--   'boutique_personal'    — small studios / personal-relationship businesses.
--   'formal_dispatch'      — adjacent-to-regulated services (notary, accountants).
--
-- Default is 'warm_professional' so existing tenants don't change
-- behavior on this migration. Operators change profile from the
-- settings page; the change takes effect on the next inbound message.
--
-- Mirrors the shape of `tenants.voice_mode` (added in
-- 20260429054959): single column, CHECK enum, NOT NULL DEFAULT.

ALTER TABLE tenants
    ADD COLUMN receptionist_voice_profile TEXT NOT NULL DEFAULT 'warm_professional'
        CHECK (receptionist_voice_profile IN (
            'warm_professional',
            'direct_transactional',
            'boutique_personal',
            'formal_dispatch'
        ));

-- migrate:down

ALTER TABLE tenants DROP COLUMN receptionist_voice_profile;
