-- migrate:up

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
    merge_labels     jsonb,
    days_to_revert   double precision,
    days_to_hotfix   double precision,
    ci_required      text CHECK (ci_required IN ('failure', 'success')),
    ci_optional      text CHECK (ci_optional IN ('failure', 'success')),
    settled          boolean     NOT NULL DEFAULT false,
    updated_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, repo, pr_number)
);

CREATE INDEX outcome_prs_merged_idx ON outcome_prs (tenant_id, repo, merged_at) WHERE merged_at IS NOT NULL;
CREATE INDEX outcome_prs_merge_sha_idx ON outcome_prs (tenant_id, repo, merge_commit_sha);
CREATE INDEX outcome_prs_unsettled_idx ON outcome_prs (tenant_id) WHERE NOT settled;

ALTER TABLE outcome_prs ENABLE ROW LEVEL SECURITY;
ALTER TABLE outcome_prs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON outcome_prs
  USING (tenant_id = riffle_current_tenant()) WITH CHECK (tenant_id = riffle_current_tenant());

GRANT SELECT, INSERT, UPDATE ON outcome_prs TO riffle_app;

-- migrate:down

DROP TABLE outcome_prs;
