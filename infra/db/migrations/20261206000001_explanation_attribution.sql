-- migrate:up

ALTER TABLE explanations
  ADD COLUMN attribution jsonb CHECK (attribution IS NULL OR jsonb_typeof(attribution) = 'object');

-- migrate:down

ALTER TABLE explanations DROP COLUMN attribution;
