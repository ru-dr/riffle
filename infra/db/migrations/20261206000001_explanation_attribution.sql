-- migrate:up

-- The full attribution of each explained score (contracts/explanation.schema.json 1.1, ADR 0035):
-- the base value, each of the top 20 inputs' contribution to the rank and to each outcome, an
-- "other N inputs" bucket and the blend remainder, which add up to the stored score. Written by
-- the scorer in the same insert as the reasons; null on rows from before this column and when
-- the attribution could not be computed (the reasons still stand). Shown only on the dashboard.
ALTER TABLE explanations
  ADD COLUMN attribution jsonb CHECK (attribution IS NULL OR jsonb_typeof(attribution) = 'object');

-- No new grant: riffle_app's table-wide SELECT and INSERT on explanations cover the new column,
-- and its UPDATE stays limited to the llm_* columns, so no service login can rewrite the
-- attribution after the scorer wrote it. riffle_readonly reads it through its default privileges.

-- migrate:down

ALTER TABLE explanations DROP COLUMN attribution;
