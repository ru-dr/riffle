-- migrate:up

CREATE TABLE explanations (
  delivery_id   text PRIMARY KEY REFERENCES score_results (delivery_id) ON DELETE CASCADE,
  tenant_id     text NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
  repo          text NOT NULL,
  pr_number     integer NOT NULL CHECK (pr_number > 0),
  model_version text NOT NULL,
  explains      text NOT NULL CHECK (explains IN ('rank_score')),
  method        text NOT NULL CHECK (method IN ('lgb_tree_shap')),
  reasons       jsonb NOT NULL CHECK (jsonb_typeof(reasons) = 'array' AND jsonb_array_length(reasons) BETWEEN 1 AND 7),
  llm_summary   text CHECK (length(llm_summary) <= 2000),
  llm_checklist jsonb CHECK (llm_checklist IS NULL OR jsonb_typeof(llm_checklist) = 'array'),
  llm_model     text,
  llm_at        timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT llm_all_or_nothing CHECK (
    (llm_summary IS NULL AND llm_model IS NULL AND llm_at IS NULL)
    OR (llm_summary IS NOT NULL AND llm_model IS NOT NULL AND llm_at IS NOT NULL)
  )
);

CREATE INDEX explanations_per_pr ON explanations (tenant_id, repo, pr_number, created_at DESC);

ALTER TABLE explanations ENABLE ROW LEVEL SECURITY;
ALTER TABLE explanations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON explanations
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

GRANT SELECT, INSERT ON explanations TO riffle_app;
GRANT UPDATE (llm_summary, llm_checklist, llm_model, llm_at) ON explanations TO riffle_app;

ALTER TABLE tenants ADD COLUMN ai_review boolean NOT NULL DEFAULT false;

-- migrate:down

ALTER TABLE tenants DROP COLUMN ai_review;
DROP TABLE explanations;
