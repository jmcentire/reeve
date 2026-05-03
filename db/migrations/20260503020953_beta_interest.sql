-- migrate:up

-- Beta interest: lead capture before tenant allocation. The
-- marketing site's reeve.tools/safety form posts here. Submissions
-- are durable records (we never lose a lead), and — when the
-- founder's tenant is configured (REEVE_BETA_INTEREST_TENANT_ID) —
-- also synthesize an inbound email in that tenant so the founder
-- reviews the lead through reeve's normal queue. Eat-the-dog-food
-- pattern: every lead arrives the same way every customer message
-- does.
--
-- Not tenant-scoped. The submission HAPPENS before the submitter
-- has a tenant of their own — they're requesting one. RLS does not
-- apply; access is gated at the application layer.
CREATE TABLE beta_interest (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email           TEXT NOT NULL CHECK (length(email) <= 320 AND email ~ '^.+@.+\..+$'),
    business_name   TEXT NOT NULL CHECK (length(business_name) BETWEEN 1 AND 200),
    -- Free-text from the operator describing what they do. Optional;
    -- the form encourages it but doesn't require it.
    vertical        TEXT CHECK (vertical IS NULL OR length(vertical) <= 500),
    -- Free-text additional notes the operator chose to share.
    notes           TEXT CHECK (notes IS NULL OR length(notes) <= 5000),
    -- Where the submission came from: the form action's hidden field.
    -- Today: 'reeve.tools/safety'. Future submissions from other
    -- pages or campaigns get distinct values.
    source          TEXT,
    -- IP and User-Agent for spam analysis. Stored but never displayed
    -- in the operator UI.
    ip_address      TEXT,
    user_agent      TEXT,
    -- Disposition tracks the founder's response: pending → contacted
    -- → onboarded / declined. The founder updates this through the
    -- operator chat surface ("mark <lead> as contacted") or via an
    -- admin route (deferred to v0.6).
    disposition     TEXT NOT NULL DEFAULT 'pending'
                    CHECK (disposition IN ('pending', 'contacted', 'onboarded', 'declined')),
    -- The synthesized inbound message id (when ingested into the
    -- founder's tenant). Lets us correlate a beta_interest row with
    -- the corresponding messages.id later. NULL when the founder
    -- tenant isn't configured.
    ingested_message_id  UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    contacted_at    TIMESTAMPTZ
);

CREATE INDEX beta_interest_disposition_idx
    ON beta_interest(disposition, created_at DESC);
CREATE INDEX beta_interest_email_idx ON beta_interest(email);
CREATE INDEX beta_interest_created_idx ON beta_interest(created_at DESC);

COMMENT ON TABLE beta_interest IS
    'Lead capture from the marketing site. Pre-tenant; not RLS-scoped.';

-- migrate:down

DROP TABLE IF EXISTS beta_interest;
