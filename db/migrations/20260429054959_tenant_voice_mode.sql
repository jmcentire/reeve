-- migrate:up

-- Per-tenant voice answer mode. Drives the voice webhook's branching
-- on call.initiated:
--
--   'voicemail'  — current 3c flow: TTS greeting + record + transcribe.
--                  Default for v0; the design partner runs this until
--                  we have data to inform live-conversation tuning.
--   'live'       — open-ended greeting that captures more context
--                  before recording ("How can I help?" instead of
--                  "Leave a message"). v0.1 will plug in real-time
--                  turn-taking via Telnyx AI Assistants under this
--                  same policy value; from the operator's perspective
--                  the policy stays 'live' across the upgrade.
--
-- Default 'voicemail' so existing tenants don't change behavior on
-- this migration.

ALTER TABLE tenants
    ADD COLUMN voice_mode TEXT NOT NULL DEFAULT 'voicemail'
        CHECK (voice_mode IN ('voicemail', 'live'));

-- migrate:down

ALTER TABLE tenants DROP COLUMN voice_mode;
