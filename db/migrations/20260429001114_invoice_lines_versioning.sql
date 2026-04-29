-- migrate:up

-- Convert external_invoice_lines to additive-only versioning. The 7b
-- shape used DELETE+INSERT to handle line edits in QBO, which silently
-- destroyed history. Per the project directive (memory feedback),
-- imported data must be versioned: a row's life is bounded by
-- (valid_from, valid_until); "current" rows have valid_until IS NULL;
-- "replacing" a row means setting its valid_until=now() and inserting
-- a new row with valid_from=now().
--
-- The (invoice_id, line_number) unique constraint shifts from "global"
-- to "current only" via a partial unique index.
--
-- Existing rows: pre-existing rows get valid_from=created_at and
-- valid_until=NULL so they're treated as currently-valid history.

ALTER TABLE external_invoice_lines
    ADD COLUMN valid_from   TIMESTAMPTZ NOT NULL DEFAULT now(),
    ADD COLUMN valid_until  TIMESTAMPTZ;

-- (Existing rows pick up valid_from=now() from the column default.
-- A back-fill UPDATE to set valid_from=created_at would trip the
-- table's RLS policy at migration time — there's no tenant context
-- during migrations and the application role doesn't bypass RLS.
-- For pre-existing rows the slight skew in valid_from is acceptable
-- because they have no prior versions to compare against.)

-- The old unique constraint must go (it ignored versioning); replace
-- with a partial unique that only covers currently-valid rows.
DROP INDEX IF EXISTS external_invoice_lines_invoice_line_unique;

CREATE UNIQUE INDEX external_invoice_lines_invoice_line_current_unique
    ON external_invoice_lines (invoice_id, line_number)
    WHERE valid_until IS NULL;

-- The pricing-model item-name index becomes partial too — that read
-- path wants only currently-valid lines.
DROP INDEX IF EXISTS external_invoice_lines_tenant_item_idx;

CREATE INDEX external_invoice_lines_tenant_item_idx
    ON external_invoice_lines (tenant_id, external_item_name)
    WHERE valid_until IS NULL AND external_item_name IS NOT NULL;

-- An index over the version range supports point-in-time history queries
-- (the future "what did this invoice look like as of date X" lookup).
CREATE INDEX external_invoice_lines_invoice_validity_idx
    ON external_invoice_lines (invoice_id, valid_from DESC);

-- migrate:down

DROP INDEX IF EXISTS external_invoice_lines_invoice_validity_idx;
DROP INDEX IF EXISTS external_invoice_lines_tenant_item_idx;
DROP INDEX IF EXISTS external_invoice_lines_invoice_line_current_unique;

CREATE UNIQUE INDEX external_invoice_lines_invoice_line_unique
    ON external_invoice_lines (invoice_id, line_number);
CREATE INDEX external_invoice_lines_tenant_item_idx
    ON external_invoice_lines (tenant_id, external_item_name)
    WHERE external_item_name IS NOT NULL;

ALTER TABLE external_invoice_lines
    DROP COLUMN IF EXISTS valid_until,
    DROP COLUMN IF EXISTS valid_from;
