-- migrate:up

-- outcome_prs: what the outcome labeler (services/outcome-labeler, ADR 0033) has learned about a tenant's closed PR,
-- kept so that later events can be matched to it and its mined_prs row rewritten as outcomes settle:
--   - at close: the merge facts, the PR's own commits and changed files (a later commit is matched against them,
--     as the repo miner does on a clone), and the merge-outcome labels from the PR's timeline (merge_labels.py);
--   - after merge: the first revert and hotfix found on the default branch, and the merge commit's CI verdict.
-- mined_prs keeps the labels; this table keeps what they are computed from. A tenant's own PRs only (ADR 0025).
CREATE TABLE outcome_prs (
    tenant_id        text        NOT NULL REFERENCES tenants (tenant_id) ON DELETE CASCADE,
    repo             text        NOT NULL,
    pr_number        bigint      NOT NULL,
    title            text,
    closed_at        timestamptz,
    merged_at        timestamptz,
    merge_commit_sha text,
    own_commits      text[]      NOT NULL DEFAULT '{}',
    changed_files    text[]      NOT NULL DEFAULT '{}',
    -- merge_labels.build_merge_labels' columns; null while the PR is open (or reopened)
    merge_labels     jsonb,
    -- days from merge to the first revert / hotfix seen (null = none seen yet, never "none")
    days_to_revert   double precision,
    days_to_hotfix   double precision,
    -- the merge commit's required and optional CI conclusions ('failure' | 'success'; null = no verdict seen)
    ci_required      text CHECK (ci_required IN ('failure', 'success')),
    ci_optional      text CHECK (ci_optional IN ('failure', 'success')),
    -- true once nothing can change any more (unmerged, or the lookahead has passed) and mined_prs has it
    settled          boolean     NOT NULL DEFAULT false,
    updated_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, repo, pr_number)
);

-- A push is matched against the repo's PRs merged within the lookahead; a check suite by its commit.
CREATE INDEX outcome_prs_merged_idx ON outcome_prs (tenant_id, repo, merged_at) WHERE merged_at IS NOT NULL;
CREATE INDEX outcome_prs_merge_sha_idx ON outcome_prs (tenant_id, repo, merge_commit_sha);
CREATE INDEX outcome_prs_unsettled_idx ON outcome_prs (tenant_id) WHERE NOT settled;

ALTER TABLE outcome_prs ENABLE ROW LEVEL SECURITY;
ALTER TABLE outcome_prs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON outcome_prs
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

-- Rows move forward (UPDATE); a reopened PR's row is cleared, not deleted. They go with the tenant (the cascade).
GRANT SELECT, INSERT, UPDATE ON outcome_prs TO riffle_app;

-- migrate:down

DROP TABLE outcome_prs;
