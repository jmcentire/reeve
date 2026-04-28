-- Postgres extensions required by reeve. Loaded once on container creation.
-- Migrations 0001+ in migrations/ assume these are already present.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS vector;
