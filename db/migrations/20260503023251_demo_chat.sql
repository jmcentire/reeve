-- migrate:up

-- Demo-chat surface for the marketing site. A public endpoint
-- (POST /demo-chat) lets prospective operators talk to Reeve a
-- few times before being asked to register interest in the
-- closed beta. Six-layer cost cap defends against DDoS + LLM-bill
-- attacks: IP blacklist → fast-failure heuristics → session
-- locks → supervisor intent classifier → message budget →
-- daily $ ceiling.
--
-- These tables are NOT tenant-scoped. They live alongside the
-- beta_interest table as pre-tenant marketing infrastructure.
-- Access goes through the auth pool (BYPASSRLS) since visitors
-- don't have tenant identity yet.

-- Per-visitor session. The session id is also the cookie value
-- the browser carries between requests.
CREATE TABLE demo_chat_session (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ip_address      TEXT,
    user_agent      TEXT,
    -- Supervisor lifecycle. 'pending' = no message yet. 'soft_rejected'
    -- = supervisor said no on first message; one more chance.
    -- 'approved' = supervisor said yes; budget begins. 'locked' =
    -- session over (rejected twice OR budget exhausted OR ban).
    state           TEXT NOT NULL DEFAULT 'pending'
                    CHECK (state IN ('pending', 'soft_rejected', 'approved', 'locked')),
    -- Visitor message count. Increments only on messages that
    -- reach the receptionist (post-approval). Doesn't count
    -- supervisor-evaluated probes.
    message_count   INTEGER NOT NULL DEFAULT 0 CHECK (message_count >= 0),
    -- Active budget. Starts at 3; escalates to 7 if the post-3
    -- quality check approves. Never exceeds 7.
    message_budget  INTEGER NOT NULL DEFAULT 3 CHECK (message_budget IN (3, 7)),
    -- Set when the session ends (locked OR registered email).
    locked_at       TIMESTAMPTZ,
    -- Free-text reason for lock. 'soft_rejected_twice', 'budget_exhausted',
    -- 'session_lockout_count', 'ip_blacklisted', 'manual', etc.
    locked_reason   TEXT,
    -- If the visitor registered interest at the email gate, link
    -- to the resulting beta_interest row.
    registered_beta_interest_id  UUID REFERENCES beta_interest(id) ON DELETE SET NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX demo_chat_session_ip_idx ON demo_chat_session(ip_address, created_at DESC);
CREATE INDEX demo_chat_session_state_idx ON demo_chat_session(state, created_at DESC);

CREATE TRIGGER demo_chat_session_set_updated_at
    BEFORE UPDATE ON demo_chat_session
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Per-message log. Captures every visitor + agent + supervisor
-- message in the session. Used for the founder's review (the
-- demo conversations land in their queue too via the synthesized
-- inbound flow) and for cost analysis.
CREATE TABLE demo_chat_message (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id      UUID NOT NULL REFERENCES demo_chat_session(id) ON DELETE CASCADE,
    role            TEXT NOT NULL CHECK (role IN ('visitor', 'agent', 'supervisor', 'system')),
    body            TEXT NOT NULL CHECK (length(body) <= 8000),
    -- Supervisor verdict (when role='supervisor'): 'approved' |
    -- 'soft_rejected' | 'locked' | 'quality_approved' | 'quality_rejected'.
    -- Other metadata as needed.
    meta            JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX demo_chat_message_session_idx
    ON demo_chat_message(session_id, created_at ASC);

-- IP blacklist. Populated by the rate-limit + fast-failure layer
-- when an address abuses the surface. Auto-expires after 24h
-- unless re-triggered.
CREATE TABLE demo_chat_blacklist (
    ip_address      TEXT PRIMARY KEY,
    reason          TEXT NOT NULL,
    blacklisted_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ NOT NULL
);

CREATE INDEX demo_chat_blacklist_expiry_idx ON demo_chat_blacklist(expires_at);

-- Cost ledger. Each LLM call (supervisor or receptionist) appends
-- a row with the estimated cost in micro-dollars. The endpoint
-- consults today's sum against the daily ceiling before making
-- another call. Append-only by convention.
CREATE TABLE demo_chat_cost_ledger (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id      UUID REFERENCES demo_chat_session(id) ON DELETE SET NULL,
    call_kind       TEXT NOT NULL CHECK (call_kind IN ('supervisor_intent', 'supervisor_quality', 'receptionist')),
    -- Cost in micro-USD (1e-6). Stored as integer to avoid float
    -- accumulation drift. 1000 = $0.001.
    cost_micro_usd  INTEGER NOT NULL CHECK (cost_micro_usd >= 0),
    input_tokens    INTEGER,
    output_tokens   INTEGER,
    cached_tokens   INTEGER,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX demo_chat_cost_ledger_day_idx ON demo_chat_cost_ledger(occurred_at);

COMMENT ON TABLE demo_chat_session IS
    'Marketing-site demo-chat session. Pre-tenant; not RLS-scoped.';

-- migrate:down

DROP TABLE IF EXISTS demo_chat_cost_ledger;
DROP TABLE IF EXISTS demo_chat_blacklist;
DROP TABLE IF EXISTS demo_chat_message;
DROP TABLE IF EXISTS demo_chat_session;
