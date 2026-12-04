-- migrate:up

-- A tenant's plan: free or pro. Set by hand for now, as an admin:
--   UPDATE tenants SET plan = 'pro' WHERE tenant_id = '<installation id>';
-- Billing (Stripe, not built) will own this column later; until then nothing else writes it.
ALTER TABLE tenants ADD COLUMN plan text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro'));

-- What each plan gets: the one place the scorer, the trainer and the dashboard read it from.
--   repo_model     the repo's own model (riffle-outcome-{owner}-{repo}@champion) may score and be trained
--   max_repos      repositories ranked, the earliest added in repos first; null is no limit. The others are
--                  stored and shown unranked with reason plan_limit (fail open: never hidden)
--   history_days   how far back the dashboard shows a PR's score history
-- A constant view, not a table: it holds no tenant data, so it needs no tenant_id or row-level security, and
-- changing an entitlement is a new migration (CREATE OR REPLACE VIEW).
CREATE VIEW plan_entitlements (plan, repo_model, max_repos, history_days) AS
  VALUES ('free', false, 5, 30),
         ('pro', true, NULL::integer, 365);

-- riffle_readonly reads it through the default privileges of 20261127000001; tenants.plan is readable by
-- riffle_app and riffle_readonly through their existing grants on tenants.
GRANT SELECT ON plan_entitlements TO riffle_app;

-- migrate:down

DROP VIEW plan_entitlements;
ALTER TABLE tenants DROP COLUMN plan;
