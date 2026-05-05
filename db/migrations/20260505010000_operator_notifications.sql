-- migrate:up

-- Operator notifications: the in-app inbox + delivery audit for
-- system-generated messages to operators. The matching preferences
-- table lets each operator pick which (notification_type, channel)
-- combinations they want.
--
-- The publisher (src/notifications/publisher.ts) writes to this
-- table when delivering the in_app channel. Email channel goes via
-- Resend (no row here for sent-emails — the email is its own
-- audit). Future SMS / push channels follow the same shape.
--
-- Note: operator-facing notifications are NOT customer-facing
-- communications. They flow through the structured notification
-- pipeline (templated, transactional, no receptionist gating).
-- Customer-facing messages remain agent-drafted via the
-- review-queue path.

CREATE TABLE operator_notifications (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id             UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    operator_id           UUID NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
    notification_type     TEXT NOT NULL,
    title                 TEXT NOT NULL,
    body                  TEXT NOT NULL,
    link_url              TEXT,
    metadata              JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- Channels the publisher attempted (email / in_app / sms / push).
    -- The in_app row exists by virtue of being in this table; this
    -- field captures the SIBLING channels that fanned out alongside
    -- the in_app drop, so the audit shows everywhere this notification
    -- went.
    delivered_channels    TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    read_at               TIMESTAMPTZ,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Inbox listing: most-recent-first per operator.
CREATE INDEX operator_notifications_operator_created_idx
    ON operator_notifications(operator_id, created_at DESC);

-- Unread badge: partial index keeps it tiny since most inbox rows
-- get marked read within minutes.
CREATE INDEX operator_notifications_unread_idx
    ON operator_notifications(operator_id, created_at DESC)
    WHERE read_at IS NULL;

-- RLS, mirroring the events / actions / operator_invites pattern.
ALTER TABLE operator_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_notifications FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON operator_notifications
    USING (tenant_id = app_current_tenant_id());

-- Application role — no UPDATE/DELETE on the body. read_at toggling
-- is the one mutation we DO allow (operators mark notifications
-- read), so we grant a narrow UPDATE on the read_at column only.
-- The grant pattern mirrors what /docs/architecture.md says about
-- the events table being append-only — same reasoning here.
GRANT UPDATE (read_at) ON operator_notifications TO reeve;

-- ============================================================
-- Per-operator preferences. The matrix is sparse: a missing row
-- means "use the default for this (type, channel)". We never
-- backfill defaults — they're computed at lookup time. Defaults
-- live in src/notifications/types.ts.
-- ============================================================

CREATE TABLE operator_notification_prefs (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id             UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    operator_id           UUID NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
    notification_type     TEXT NOT NULL,
    channel               TEXT NOT NULL
                          CHECK (channel IN ('email', 'in_app', 'sms', 'push')),
    enabled               BOOLEAN NOT NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (operator_id, notification_type, channel)
);

CREATE INDEX operator_notification_prefs_operator_idx
    ON operator_notification_prefs(operator_id);

ALTER TABLE operator_notification_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_notification_prefs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON operator_notification_prefs
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS operator_notification_prefs;
DROP TABLE IF EXISTS operator_notifications;
