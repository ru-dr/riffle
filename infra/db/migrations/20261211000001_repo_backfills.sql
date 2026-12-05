-- migrate:up

-- History backfill requests (ADR 0040): one row per tenant and repo. A repo inserted enabled, or switched from off
-- to on, is set to pending by the trigger below; the repo-backfill CronJob (python -m pr_miner backfill) claims it,
-- mines the repo's recent closed PRs into mined_prs and rescores its open PRs.
CREATE TABLE repo_backfills (
  tenant_id    text NOT NULL,
  repo_id      bigint NOT NULL,
  full_name    text NOT NULL,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  not_before   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  finished_at  timestamptz,
  attempts     integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  rows_written integer CHECK (rows_written >= 0),
  rescored     integer CHECK (rescored >= 0),
  error        text,
  PRIMARY KEY (tenant_id, repo_id),
  FOREIGN KEY (tenant_id, repo_id) REFERENCES repos (tenant_id, repo_id) ON DELETE CASCADE
);

ALTER TABLE repo_backfills ENABLE ROW LEVEL SECURITY;
ALTER TABLE repo_backfills FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON repo_backfills
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

GRANT SELECT, INSERT, UPDATE ON repo_backfills TO riffle_app;

-- Runs as the writer of repos (riffle_app, with app.tenant_id set), so the policy above applies.
CREATE FUNCTION riffle_request_backfill() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.enabled AND (TG_OP = 'INSERT' OR NOT OLD.enabled) THEN
    INSERT INTO repo_backfills (tenant_id, repo_id, full_name)
    VALUES (NEW.tenant_id, NEW.repo_id, NEW.full_name)
    ON CONFLICT (tenant_id, repo_id) DO UPDATE SET
      full_name = EXCLUDED.full_name, status = 'pending', requested_at = now(), not_before = now(),
      attempts = 0, error = NULL
    WHERE repo_backfills.status <> 'running';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER repos_request_backfill
  AFTER INSERT OR UPDATE OF enabled ON repos
  FOR EACH ROW EXECUTE FUNCTION riffle_request_backfill();

-- migrate:down

DROP TRIGGER repos_request_backfill ON repos;
DROP FUNCTION riffle_request_backfill();
DROP TABLE repo_backfills;
