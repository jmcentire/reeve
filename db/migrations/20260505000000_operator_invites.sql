-- migrate:up

-- Operator invites: the path by which a tenant grows beyond its
-- bootstrap (signup) operator. The owner of a tenant invites a new
-- operator by email + role; the invitee receives a magic-link-style
-- email with a single-use token that, when clicked, creates the
-- operator and signs them in.
--
-- Invites are append-style: revoking sets revoked_at rather than
-- deleting the row. That preserves the audit trail of who invited
-- whom + who revoked invites + when.
--
-- Token storage: tokens are SHA-256-hashed hex (matching the magic_links
-- pattern). The raw token leaves the system once, in the email body.
-- The DB stores only the hash; lookup by raw token rehashes and
-- compares. A leak of the database does not give an attacker valid
-- invite tokens.
--
-- Owner role is special and NEVER invitable. The first owner is set
-- via the signup flow; subsequent owner changes go through the
-- transfer-ownership operation in src/web/operator/team.tsx. The role
-- CHECK below allows 'owner' (defense in depth — the persistence layer
-- and route layer also reject it) but the partial index ensures only
-- one active owner per tenant.

CREATE TABLE operator_invites (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id             UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    email                 CITEXT NOT NULL,
    role                  TEXT NOT NULL
                          CHECK (role IN ('owner', 'journeyman', 'apprentice', 'bookkeeper', 'read_only')),
    display_name          TEXT,
    invited_by            UUID NOT NULL REFERENCES operators(id) ON DELETE RESTRICT,
    token_hash            TEXT NOT NULL,
    expires_at            TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '7 days'),
    accepted_at           TIMESTAMPTZ,
    accepted_operator_id  UUID REFERENCES operators(id) ON DELETE SET NULL,
    revoked_at            TIMESTAMPTZ,
    revoked_by            UUID REFERENCES operators(id) ON DELETE SET NULL,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One pending invite per (tenant, email). The partial predicate keeps
-- accepted + revoked rows around (audit) while preventing a duplicate
-- pending invite from being created. To re-invite the same email after
-- revoking, the previous row stays archived in place; a new row is
-- inserted that matches the partial predicate.
CREATE UNIQUE INDEX operator_invites_pending_unique
    ON operator_invites(tenant_id, email)
    WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- Token lookup index. Token hashes are unique by construction (the
-- raw token is 32 random bytes); this enforces it at the DB level
-- and gives the lookup an O(log n) path.
CREATE UNIQUE INDEX operator_invites_token_hash_unique
    ON operator_invites(token_hash);

-- Listing index for the management page (newest first per tenant).
CREATE INDEX operator_invites_tenant_created_idx
    ON operator_invites(tenant_id, created_at DESC);

-- RLS, mirroring the events / actions pattern. The auth pool (which
-- the accept-invite flow uses pre-context) has BYPASSRLS.
ALTER TABLE operator_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_invites FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON operator_invites
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS operator_invites;
