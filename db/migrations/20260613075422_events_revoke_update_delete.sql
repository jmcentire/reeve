-- migrate:up

-- GAP-F-005: events not truly append-only for the application role.
--
-- The hard rule "Application role has no UPDATE/DELETE on events" is
-- documented as VERIFIED (CLAUDE.md, docs/build-plan.md,
-- docs/unified-decision-event-schema.md) but was never enforced at the
-- grant level. Append-only rested ONLY on the BEFORE UPDATE/DELETE/TRUNCATE
-- triggers (20260427211000_events_append_only). Triggers are owner-
-- disableable (ALTER TABLE events DISABLE TRIGGER), so any role that can
-- both write to events AND owns the table could rewrite history. The only
-- existing REVOKE is on business_analyses (20260505020000), which comments
-- "Mirrors the events-table grant pattern" — but events never got that grant.
--
-- Fix: REVOKE UPDATE, DELETE on events from the application role so the
-- privilege is removed at the catalog level, independent of triggers. The
-- app role keeps SELECT + INSERT (append-only). The append-only triggers
-- stay as defense-in-depth and to block TRUNCATE.
--
-- This mirrors business_analyses (20260505020000:62). The companion change
-- in ops/scripts/setup-neon-roles.ts removes UPDATE/DELETE from the events
-- grant in the production (Neon) role bootstrap so fresh provisioning never
-- re-grants them; that script's ALTER DEFAULT PRIVILEGES affects only
-- tables created AFTER it runs, and events already exists by migration
-- time, so this table-level REVOKE is the authoritative enforcement.
--
-- Owner-role note: making events owned by a role distinct from the runtime
-- role (so the runtime role cannot DISABLE TRIGGER) is the stronger control.
-- In production (Neon) `reeve` is already NOT the table owner — migrations
-- run as neondb_owner and `reeve` is a separate NOBYPASSRLS role — so it
-- cannot disable triggers there. In the local/dev stub everything is owned
-- by `reeve` (docker POSTGRES_USER=reeve), and introducing a separate owner
-- role into that single-role bootstrap is impractical for v0. The REVOKE +
-- the privilege integration test are sufficient enforcement; the owner
-- separation is already true where it matters (production).

REVOKE UPDATE, DELETE ON events FROM reeve;

-- migrate:down

GRANT UPDATE, DELETE ON events TO reeve;
