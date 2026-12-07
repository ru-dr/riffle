-- migrate:up

-- The dashboard's live queue: every write that changes an installation's open queue sends
-- pg_notify('queue_changed', {"tenant", "repo", "pr", "kind"}). Ids only, never PR content: a listener learns
-- that something changed and re-reads through row-level security. kind is "opened" (a PR's first score),
-- "scored" (a later score) or "closed" (closed_at set). Rows without a tenant (the public corpus) say nothing.

CREATE FUNCTION riffle_notify_queue_changed() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  kind text;
BEGIN
  IF NEW.tenant_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'score_results' THEN
    -- RLS hides other tenants' rows; this reads the same tenant's earlier scores only.
    kind := CASE WHEN EXISTS (
      SELECT 1 FROM score_results s
       WHERE s.tenant_id = NEW.tenant_id AND s.repo = NEW.repo AND s.pr_number = NEW.pr_number
         AND s.delivery_id <> NEW.delivery_id
    ) THEN 'scored' ELSE 'opened' END;
  ELSE
    -- outcome_prs, mined_prs: only the moment closed_at becomes set.
    IF NEW.closed_at IS NULL OR (TG_OP = 'UPDATE' AND OLD.closed_at IS NOT NULL) THEN
      RETURN NULL;
    END IF;
    -- Only a PR the queue shows (scored in its 60-day window): a backfill of old outcomes says nothing.
    IF NOT EXISTS (
      SELECT 1 FROM score_results s
       WHERE s.tenant_id = NEW.tenant_id AND s.repo = NEW.repo AND s.pr_number = NEW.pr_number
         AND s.scored_at > now() - interval '60 days'
    ) THEN
      RETURN NULL;
    END IF;
    kind := 'closed';
  END IF;
  PERFORM pg_notify('queue_changed', json_build_object(
    'tenant', NEW.tenant_id, 'repo', NEW.repo, 'pr', NEW.pr_number, 'kind', kind)::text);
  RETURN NULL;
END
$$;

CREATE TRIGGER queue_changed AFTER INSERT ON score_results
  FOR EACH ROW EXECUTE FUNCTION riffle_notify_queue_changed();
CREATE TRIGGER queue_changed AFTER INSERT OR UPDATE OF closed_at ON outcome_prs
  FOR EACH ROW EXECUTE FUNCTION riffle_notify_queue_changed();
CREATE TRIGGER queue_changed AFTER INSERT OR UPDATE OF closed_at ON mined_prs
  FOR EACH ROW EXECUTE FUNCTION riffle_notify_queue_changed();

-- migrate:down

DROP TRIGGER queue_changed ON mined_prs;
DROP TRIGGER queue_changed ON outcome_prs;
DROP TRIGGER queue_changed ON score_results;
DROP FUNCTION riffle_notify_queue_changed();
