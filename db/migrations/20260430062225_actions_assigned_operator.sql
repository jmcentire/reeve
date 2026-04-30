-- migrate:up

-- Per-action operator assignment. Drives role-scoped review-queue
-- visibility: an apprentice sees only actions assigned to them; a
-- journeyman sees their own assignments + unassigned work-category
-- items. NULL means "no operator assigned yet" (the agent proposed it
-- on behalf of the tenant, awaiting routing).
--
-- The Logistics agent (v0.5, task #60 follow-up) picks who gets a piece
-- of work and stamps assigned_operator_id at proposal time. For
-- non-work-category actions (financial, policy, restricted ops), the
-- column stays NULL — those route by category, not by assignment.
--
-- ON DELETE SET NULL: if an operator is removed (archived → deleted), the
-- action's history stays intact; only the link is dropped. Owners are
-- effectively undeletable (the tenant has them by foreign keys), so this
-- mostly handles non-owner archival.

ALTER TABLE actions
    ADD COLUMN assigned_operator_id UUID REFERENCES operators(id) ON DELETE SET NULL;

-- Partial index: only rows with an assignment. Drives the apprentice
-- "own queue" query.
CREATE INDEX actions_assigned_operator_idx
    ON actions(tenant_id, assigned_operator_id)
    WHERE assigned_operator_id IS NOT NULL;

-- migrate:down

DROP INDEX IF EXISTS actions_assigned_operator_idx;
ALTER TABLE actions DROP COLUMN IF EXISTS assigned_operator_id;
