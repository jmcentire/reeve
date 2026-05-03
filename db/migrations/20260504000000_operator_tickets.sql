-- migrate:up

-- Operator-managed work items that are NOT actions. Where actions
-- are draftable agent proposals (send a reply, book an appointment,
-- issue an invoice), tickets are operator follow-ups: "remind the
-- customer at the duplex about their inspection in 90 days," "order
-- more parts before Friday's job," "renew the TCPA consent for these
-- five customers by month-end."
--
-- Tickets are first-class state. They show up alongside the review
-- queue in the operator UI, they emit events, and the apprentice
-- can eventually train on operator ticket-completion patterns the
-- same way it trains on action-disposition patterns.
--
-- Optional foreign keys: customer_id (when the ticket is about a
-- specific customer), action_id (when the ticket was spawned from a
-- declined or edited action), parent_ticket_id (subtask pattern).

CREATE TABLE tickets (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

    -- Optional links to other entities. ON DELETE SET NULL because
    -- the ticket survives even if the customer is forgotten or the
    -- action is hard-deleted (rare; events table is append-only but
    -- actions can in principle be GDPR-erased).
    customer_id     UUID REFERENCES customers(id) ON DELETE SET NULL,
    action_id       UUID REFERENCES actions(id) ON DELETE SET NULL,
    parent_ticket_id UUID REFERENCES tickets(id) ON DELETE SET NULL,

    title           TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
    description     TEXT,

    -- Status lifecycle: open → (in_progress) → done | cancelled.
    -- Operators can move tickets between any pair of statuses; the
    -- simulation harness verifies the valid-pair set.
    status          TEXT NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open', 'in_progress', 'done', 'cancelled')),

    -- Priority is operator-set; the agent never assigns priority to
    -- proposed tickets (apprentice may eventually surface a
    -- recommendation, but never automatically applies).
    priority        TEXT NOT NULL DEFAULT 'medium'
                    CHECK (priority IN ('low', 'medium', 'high', 'urgent')),

    -- Optional ISO date (no time component — tickets are
    -- coarsely-timed; a calendar event belongs in bookings instead).
    due_date        DATE,

    -- Owner is an operator id when assigned, NULL when unassigned
    -- (defaults to "the operator who looks at the queue first").
    -- ON DELETE SET NULL in case the owner is removed from the
    -- tenant; the ticket survives.
    owner_id        UUID REFERENCES operators(id) ON DELETE SET NULL,

    -- Operator who originally created (or whose agent proposed the
    -- creation of) the ticket. NULL when proposed by the receptionist
    -- and not yet approved by an operator (see
    -- proposed_by_action_id). Cannot be removed mid-life because
    -- audit needs the chain.
    created_by_operator_id UUID REFERENCES operators(id) ON DELETE SET NULL,

    -- When set, this ticket was proposed by an agent's `propose_ticket`
    -- tool and the action_id captures the proposal. Operator approval
    -- of that action turns this NULL after the ticket is "real" or
    -- keeps it set for audit history.
    proposed_by_action_id UUID REFERENCES actions(id) ON DELETE SET NULL,

    completed_at    TIMESTAMPTZ,
    cancelled_at    TIMESTAMPTZ,
    cancellation_reason TEXT,

    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Tenant-scoped lookups dominate. Status partial indexes for the
-- common operator-UI queries ("show me my open tickets").
CREATE INDEX tickets_tenant_status_idx
    ON tickets (tenant_id, status, due_date NULLS LAST, created_at DESC);

CREATE INDEX tickets_tenant_owner_open_idx
    ON tickets (tenant_id, owner_id, due_date NULLS LAST)
    WHERE status IN ('open', 'in_progress');

CREATE INDEX tickets_customer_idx
    ON tickets (tenant_id, customer_id, created_at DESC)
    WHERE customer_id IS NOT NULL;

-- RLS so the application role can never see another tenant's
-- tickets. Same pattern as every other business table.
ALTER TABLE tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE tickets FORCE ROW LEVEL SECURITY;

CREATE POLICY tickets_tenant_isolation ON tickets
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid)
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE TRIGGER tickets_set_updated_at
    BEFORE UPDATE ON tickets
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE tickets IS
    'Operator-managed work items that are not actions. v0.6+. Companion to the review queue: actions are drafts to ship, tickets are follow-ups to remember.';

-- migrate:down

DROP TABLE IF EXISTS tickets;
