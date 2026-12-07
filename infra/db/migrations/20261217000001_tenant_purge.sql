-- migrate:up

-- When a tenant was marked for deletion (the App uninstalled). Set and cleared by a trigger, so every writer of
-- tenants.status (the installation worker, people by hand) keeps it right: becoming 'deleting' stamps it, leaving
-- 'deleting' (installed again, unsuspended) clears it.
ALTER TABLE tenants ADD COLUMN deleting_since timestamptz;

-- Existing uninstalls: updated_at was set when the row became 'deleting' and nothing changes such a row since, so it
-- is the mark time or later (never earlier: no tenant is purged before its 30 days).
UPDATE tenants SET deleting_since = updated_at WHERE status = 'deleting';

ALTER TABLE tenants ADD CONSTRAINT deleting_since_iff_deleting
  CHECK ((status = 'deleting') = (deleting_since IS NOT NULL));

CREATE FUNCTION riffle_tenants_deleting_since() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF NEW.status = 'deleting' THEN
    IF TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'deleting' THEN
      NEW.deleting_since := now();
    ELSE
      NEW.deleting_since := OLD.deleting_since;   -- a second uninstall event does not restart the 30 days
    END IF;
  ELSE
    NEW.deleting_since := NULL;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER tenants_deleting_since BEFORE INSERT OR UPDATE OF status, deleting_since ON tenants
  FOR EACH ROW EXECUTE FUNCTION riffle_tenants_deleting_since();

CREATE INDEX tenants_deleting ON tenants (deleting_since) WHERE status = 'deleting';

-- The daily purge (python -m pr_miner purge) logs in as its own user with only this role, never riffle_app: it may
-- see every tenant's status (to keep a repo model an account installed again still uses), read the repo names of
-- tenants due for deletion, and delete those tenants. ON DELETE CASCADE removes every other tenant table's rows
-- (repo_backfills through repos). The 30 days are enforced here as well as in the job.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'riffle_tenant_purge') THEN
    CREATE ROLE riffle_tenant_purge NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

CREATE FUNCTION riffle_tenant_purge_due(p_tenant text) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$
    SELECT EXISTS (SELECT 1 FROM tenants t WHERE t.tenant_id = p_tenant AND t.status = 'deleting'
                     AND t.deleting_since <= now() - interval '30 days')
  $$;

GRANT USAGE ON SCHEMA public TO riffle_tenant_purge;
GRANT EXECUTE ON FUNCTION riffle_tenant_purge_due(text) TO riffle_tenant_purge;
GRANT SELECT (tenant_id, account_login, status, deleting_since) ON tenants TO riffle_tenant_purge;
GRANT DELETE ON tenants TO riffle_tenant_purge;
GRANT SELECT (tenant_id, full_name) ON repos TO riffle_tenant_purge;
GRANT SELECT (tenant_id, repo) ON score_results TO riffle_tenant_purge;
GRANT SELECT (tenant_id, repo) ON model_health TO riffle_tenant_purge;

CREATE POLICY purge_list ON tenants FOR SELECT TO riffle_tenant_purge USING (true);
CREATE POLICY purge_delete ON tenants FOR DELETE TO riffle_tenant_purge USING (true);
-- Restrictive: setting app.tenant_id does not widen what the purge may delete or read.
CREATE POLICY purge_only_due ON tenants AS RESTRICTIVE FOR DELETE TO riffle_tenant_purge
  USING (status = 'deleting' AND deleting_since <= now() - interval '30 days');
CREATE POLICY purge_read ON repos FOR SELECT TO riffle_tenant_purge USING (true);
CREATE POLICY purge_only_due ON repos AS RESTRICTIVE FOR SELECT TO riffle_tenant_purge
  USING (riffle_tenant_purge_due(tenant_id));
CREATE POLICY purge_read ON score_results FOR SELECT TO riffle_tenant_purge USING (true);
CREATE POLICY purge_only_due ON score_results AS RESTRICTIVE FOR SELECT TO riffle_tenant_purge
  USING (riffle_tenant_purge_due(tenant_id));
CREATE POLICY purge_read ON model_health FOR SELECT TO riffle_tenant_purge USING (true);
CREATE POLICY purge_only_due ON model_health AS RESTRICTIVE FOR SELECT TO riffle_tenant_purge
  USING (riffle_tenant_purge_due(tenant_id));

-- migrate:down

DROP POLICY purge_only_due ON model_health;
DROP POLICY purge_read ON model_health;
DROP POLICY purge_only_due ON score_results;
DROP POLICY purge_read ON score_results;
DROP POLICY purge_only_due ON repos;
DROP POLICY purge_read ON repos;
DROP POLICY purge_only_due ON tenants;
DROP POLICY purge_delete ON tenants;
DROP POLICY purge_list ON tenants;
REVOKE ALL ON model_health, score_results, repos, tenants FROM riffle_tenant_purge;
REVOKE ALL ON FUNCTION riffle_tenant_purge_due(text) FROM riffle_tenant_purge;
REVOKE USAGE ON SCHEMA public FROM riffle_tenant_purge;
DROP FUNCTION riffle_tenant_purge_due(text);
DROP INDEX tenants_deleting;
DROP TRIGGER tenants_deleting_since ON tenants;
DROP FUNCTION riffle_tenants_deleting_since();
ALTER TABLE tenants DROP CONSTRAINT deleting_since_iff_deleting;
ALTER TABLE tenants DROP COLUMN deleting_since;
