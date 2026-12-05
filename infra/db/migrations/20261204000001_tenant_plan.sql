-- migrate:up

ALTER TABLE tenants ADD COLUMN plan text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro'));

CREATE VIEW plan_entitlements (plan, repo_model, max_repos, history_days) AS
  VALUES ('free', false, 5, 30),
         ('pro', true, NULL::integer, 365);

GRANT SELECT ON plan_entitlements TO riffle_app;

-- migrate:down

DROP VIEW plan_entitlements;
ALTER TABLE tenants DROP COLUMN plan;
