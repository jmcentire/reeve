-- migrate:up

-- Extensions reeve depends on. CREATE EXTENSION IF NOT EXISTS so this
-- migration is idempotent against pre-bootstrapped local Postgres.

CREATE EXTENSION IF NOT EXISTS pgcrypto;       -- gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS citext;          -- case-insensitive text (emails)
CREATE EXTENSION IF NOT EXISTS pg_trgm;         -- fuzzy text matching (customer dedup)
CREATE EXTENSION IF NOT EXISTS btree_gist;      -- GiST exclusion constraints (booking time slots)
CREATE EXTENSION IF NOT EXISTS vector;          -- pgvector (semantic recall, v0.5+)

-- migrate:down

-- Extensions are not removed in downgrades; they may be in use by other code.
