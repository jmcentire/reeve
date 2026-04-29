-- migrate:up

-- Post-review cleanup. Three classes of fix:
--
-- 1. FK ON DELETE behavior on audit/operator columns. Today these
--    default to NO ACTION, which means a missed app-level
--    anonymization step in the compliance gateway makes a customer
--    delete fail with a confusing FK error instead of leaving an
--    audit-friendly NULL trail. SET NULL is the right behavior for
--    audit columns: the row stays (it's the audit record); the
--    pointer to the deleted entity becomes NULL.
--
-- 2. Currency format CHECKs on payments-shaped tables. Pricing models
--    already enforce `^[A-Z]{3}$`; payments and external_payments did
--    not, leaving room for case drift between importers ('USD' vs
--    'usd' grouping separately).
--
-- 3. Partial index on inbound messages awaiting a draft. The cycle
--    handler scans `direction='inbound' AND action_id IS NULL AND
--    channel IN (...)` every tick; without an index it's a full table
--    scan once message volume grows.
--
-- All FK changes use NOT VALID for the same reason as the prior
-- pricing_models cascade fix: FORCE ROW LEVEL SECURITY on the parent
-- tables makes the validation scan trip the tenant-context guard
-- when run as the migration role. Existing rows already satisfy the
-- prior constraint, so skipping validation is safe.

-- ---------- 1. FK ON DELETE clauses ----------

ALTER TABLE actions
    DROP CONSTRAINT actions_customer_id_fkey;
ALTER TABLE actions
    ADD CONSTRAINT actions_customer_id_fkey
        FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL NOT VALID;

ALTER TABLE actions
    DROP CONSTRAINT actions_operator_id_fkey;
ALTER TABLE actions
    ADD CONSTRAINT actions_operator_id_fkey
        FOREIGN KEY (operator_id) REFERENCES operators(id) ON DELETE SET NULL NOT VALID;

ALTER TABLE actions
    DROP CONSTRAINT actions_conversation_id_fkey;
ALTER TABLE actions
    ADD CONSTRAINT actions_conversation_id_fkey
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE SET NULL NOT VALID;

ALTER TABLE messages
    DROP CONSTRAINT messages_author_operator_id_fkey;
ALTER TABLE messages
    ADD CONSTRAINT messages_author_operator_id_fkey
        FOREIGN KEY (author_operator_id) REFERENCES operators(id) ON DELETE SET NULL NOT VALID;

-- ---------- 2. Currency format CHECKs ----------
-- Only `payments` (internal, stores 'USD') and `external_payments`
-- (vendor passthrough; Stripe stores lowercase per Stripe convention)
-- have a currency column today. Internal: enforce uppercase ISO-4217.
-- External: enforce 3-letter shape, case-insensitive (vendor decides).

ALTER TABLE payments
    ADD CONSTRAINT payments_currency_shape CHECK (currency ~ '^[A-Z]{3}$') NOT VALID;

ALTER TABLE external_payments
    ADD CONSTRAINT external_payments_currency_shape CHECK (currency ~ '^[A-Za-z]{3}$') NOT VALID;

-- ---------- 3. Partial index on inbound messages ----------

CREATE INDEX messages_needs_draft_idx
    ON messages (created_at ASC)
    WHERE direction = 'inbound'
      AND action_id IS NULL
      AND channel IN ('email', 'sms', 'voice');

-- migrate:down

DROP INDEX IF EXISTS messages_needs_draft_idx;

ALTER TABLE external_payments DROP CONSTRAINT IF EXISTS external_payments_currency_shape;
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_currency_shape;

ALTER TABLE messages
    DROP CONSTRAINT messages_author_operator_id_fkey;
ALTER TABLE messages
    ADD CONSTRAINT messages_author_operator_id_fkey
        FOREIGN KEY (author_operator_id) REFERENCES operators(id) NOT VALID;

ALTER TABLE actions
    DROP CONSTRAINT actions_conversation_id_fkey;
ALTER TABLE actions
    ADD CONSTRAINT actions_conversation_id_fkey
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) NOT VALID;

ALTER TABLE actions
    DROP CONSTRAINT actions_operator_id_fkey;
ALTER TABLE actions
    ADD CONSTRAINT actions_operator_id_fkey
        FOREIGN KEY (operator_id) REFERENCES operators(id) NOT VALID;

ALTER TABLE actions
    DROP CONSTRAINT actions_customer_id_fkey;
ALTER TABLE actions
    ADD CONSTRAINT actions_customer_id_fkey
        FOREIGN KEY (customer_id) REFERENCES customers(id) NOT VALID;
