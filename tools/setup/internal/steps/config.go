package steps

import (
	"context"
	"fmt"
	"strings"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// tfEnvs is where the Terraform roots live (setup.sh's $TF).
const tfEnvs = "infra/terraform/envs"

// hclList turns "a,b" into ["a", "b"] (empty: []).
func hclList(csv string) string {
	var out []string
	if csv != "" {
		for _, e := range strings.Split(csv, ",") {
			out = append(out, `"`+e+`"`)
		}
	}
	return "[" + strings.Join(out, ", ") + "]"
}

// configFiles returns the four files step_config writes, path -> content, in write order.
func configFiles(a core.Answers) [][2]string {
	protect, force := "false", "true"
	if a.Get("PROTECT") == "yes" {
		protect, force = "true", "false"
	}
	haDB, haRedis := "ZONAL", "BASIC"
	if a.Get("HIGH_AVAILABILITY") == "yes" {
		haDB, haRedis = "REGIONAL", "STANDARD_HA"
	}
	env := a.Get("ENVIRONMENT")
	bucket := a.Get("STATE_BUCKET")
	return [][2]string{
		{tfEnvs + "/platform/backend.hcl", fmt.Sprintf(`# Written by riffle-setup
bucket = "%s"
prefix = "riffle/%s/platform"
`, bucket, env)},
		{tfEnvs + "/platform/terraform.tfvars", fmt.Sprintf(`# Written by riffle-setup from .riffle/setup.env. Nothing here is secret.
project_id        = "%s"
region            = "%s"
environment       = "%s"
github_repository = "%s"
state_bucket      = "%s"
alert_emails      = %s

cluster_deletion_protection = %s
db_deletion_protection      = %s
redis_deletion_protection   = %s
storage_force_destroy       = %s
db_availability_type        = "%s"
redis_tier                  = "%s"
`, a.Get("GCP_PROJECT"), a.Get("GCP_REGION"), env, a.Get("GITHUB_REPO"), bucket, hclList(a.Get("ALERT_EMAILS")),
			protect, protect, protect, force, haDB, haRedis)},
		{tfEnvs + "/bootstrap/backend.hcl", fmt.Sprintf(`# Written by riffle-setup
bucket = "%s"
prefix = "riffle/%s/bootstrap"
`, bucket, env)},
		{tfEnvs + "/bootstrap/terraform.tfvars", fmt.Sprintf(`# Written by riffle-setup from .riffle/setup.env. Nothing here is secret.
project_id            = "%s"
region                = "%s"
cluster_name          = "riffle-%s"
git_repo_url          = "https://github.com/%s.git"
git_revision          = "%s"
state_bucket          = "%s"
platform_state_prefix = "riffle/%s/platform"
`, a.Get("GCP_PROJECT"), a.Get("GCP_REGION"), env, a.Get("GITHUB_REPO"), a.Get("ARGO_REVISION"), bucket, env)},
	}
}

// Config writes both Terraform roots' backend.hcl and terraform.tfvars from the answers (setup.sh's step_config).
func Config(ctx context.Context, c *core.Ctx) error {
	normalizeAnswers(c.A)
	for _, f := range configFiles(c.A) {
		if err := c.R.WriteFile(f[0], f[1], 0o644); err != nil {
			return err
		}
		if !c.DryRun {
			c.UI.OK("wrote " + f[0])
		}
	}
	return nil
}
