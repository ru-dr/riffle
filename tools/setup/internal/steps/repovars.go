package steps

import (
	"context"
	"errors"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// ghReady reports whether gh is installed and signed in (setup.sh's gh_ready).
func ghReady(ctx context.Context, c *core.Ctx) bool {
	if !core.Have("gh") {
		return false
	}
	_, err := c.R.Read(ctx, "gh", "auth", "status")
	return err == nil
}

// RepoVars sets the three repository variables the images workflow needs, from the platform's outputs.
func RepoVars(ctx context.Context, c *core.Ctx) error {
	repo := c.A.Get("GITHUB_REPO")
	vars := []struct{ name, path string }{
		{"GCP_WORKLOAD_IDENTITY_PROVIDER", "github_actions.workload_identity_provider"},
		{"GCP_CI_IMAGES_SERVICE_ACCOUNT", "github_actions.ci_images_service_account"},
		{"GCP_IMAGE_REGISTRY", "image_registry"},
	}
	vals := make([]string, len(vars))
	for i, v := range vars {
		s, err := c.TFString(ctx, "platform", v.path)
		if err != nil {
			return err
		}
		vals[i] = s
	}
	if !c.DryRun && !ghReady(ctx, c) {
		c.UI.Info("Set these repository variables on https://github.com/" + repo + "/settings/variables/actions")
		for i, v := range vars {
			c.UI.Info("  " + v.name + "  " + vals[i])
		}
		c.UI.Info("Also make sure Actions are enabled on the fork: https://github.com/" + repo + "/actions")
		ok, err := c.UI.Confirm("Are they set?")
		if err != nil {
			return err
		}
		if !ok {
			return errors.New("stopped; set the variables or run ./setup.sh cloud again")
		}
		return nil
	}
	if !c.DryRun {
		if enabled, err := c.R.Read(ctx, "gh", "api", "repos/"+repo+"/actions/permissions", "--jq", ".enabled"); err == nil && enabled != "true" {
			c.UI.Warn("GitHub Actions are off on " + repo + " (forks start with them off).")
			c.UI.Info("Turn them on at https://github.com/" + repo + "/actions")
			ok, err := c.UI.Confirm("Are Actions enabled now?")
			if err != nil {
				return err
			}
			if !ok {
				return errors.New("stopped; enable Actions on the fork, then run ./setup.sh cloud again")
			}
		}
	}
	ok, err := c.UI.Confirm("Set GCP_WORKLOAD_IDENTITY_PROVIDER, GCP_CI_IMAGES_SERVICE_ACCOUNT and GCP_IMAGE_REGISTRY on " + repo + "?")
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("stopped; set the variables or run ./setup.sh cloud again")
	}
	for i, v := range vars {
		if err := c.R.Run(ctx, "gh", "variable", "set", v.name, "--repo", repo, "--body", vals[i]); err != nil {
			return err
		}
	}
	return nil
}
