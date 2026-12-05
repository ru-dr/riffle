package steps

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// verifyProject checks that the project exists and has billing (setup.sh's verify_project). In dry run the
// commands are shown, not run.
func verifyProject(ctx context.Context, c *core.Ctx) error {
	p := c.A.Get("GCP_PROJECT")
	desc := []string{"projects", "describe", p, "--format=value(projectId)"}
	bill := []string{"billing", "projects", "describe", p, "--format=value(billingEnabled)"}
	if c.DryRun {
		c.UI.Command("gcloud " + strings.Join(desc, " "))
		c.UI.Command("gcloud " + strings.Join(bill, " "))
		return nil
	}
	id, err := c.R.Read(ctx, "gcloud", desc...)
	if err != nil || id == "" {
		return fmt.Errorf("project %s not found, or you cannot see it (create it at https://console.cloud.google.com/projectcreate)", p)
	}
	billing, err := c.R.Read(ctx, "gcloud", bill...)
	if err != nil {
		c.UI.Warn(fmt.Sprintf("could not read billing for %s (needs the Cloud Billing API); Terraform will fail without billing", p))
		return nil
	}
	if billing != "True" {
		return fmt.Errorf("billing is not enabled on %s: https://console.cloud.google.com/billing/linkedaccount?project=%s", p, p)
	}
	return nil
}

// Project checks the GCP project exists and has billing.
func Project(ctx context.Context, c *core.Ctx) error {
	if err := verifyProject(ctx, c); err != nil {
		return err
	}
	c.UI.OK(fmt.Sprintf("project %s exists, billing enabled", c.A.Get("GCP_PROJECT")))
	return nil
}

var apiRe = regexp.MustCompile(`"[a-z0-9.-]+\.googleapis\.com"`)

// platformAPIs reads the API list from envs/platform/locals.tf, as setup.sh's step_apis does.
func platformAPIs(root string) ([]string, error) {
	p := filepath.Join(root, tfEnvs, "platform", "locals.tf")
	b, err := os.ReadFile(p)
	if err != nil {
		return nil, err
	}
	var apis []string
	for _, m := range apiRe.FindAllString(string(b), -1) {
		apis = append(apis, strings.Trim(m, `"`))
	}
	if len(apis) == 0 {
		return nil, fmt.Errorf("no APIs found in %s/platform/locals.tf", tfEnvs)
	}
	return apis, nil
}

// APIs enables every API the platform root lists.
func APIs(ctx context.Context, c *core.Ctx) error {
	apis, err := platformAPIs(c.Root)
	if err != nil {
		return err
	}
	c.UI.Info(fmt.Sprintf("Enabling %d APIs (from envs/platform/locals.tf)", len(apis)))
	args := append([]string{"services", "enable"}, apis...)
	args = append(args, "--project", c.A.Get("GCP_PROJECT"))
	return c.R.Run(ctx, "gcloud", args...)
}

// StateBucket creates the Terraform state bucket if missing and turns on object versioning.
func StateBucket(ctx context.Context, c *core.Ctx) error {
	p := c.A.Get("GCP_PROJECT")
	bucket := "gs://" + c.A.Get("STATE_BUCKET")
	if bucket == "gs://" {
		return errors.New("STATE_BUCKET is not set")
	}
	exists := false
	if !c.DryRun {
		_, err := c.R.Read(ctx, "gcloud", "storage", "buckets", "describe", bucket, "--project", p)
		exists = err == nil
	}
	if exists {
		c.UI.OK(bucket + " exists")
	} else if err := c.R.Run(ctx, "gcloud", "storage", "buckets", "create", bucket, "--project", p,
		"--location", c.A.Get("GCP_REGION"), "--uniform-bucket-level-access", "--public-access-prevention"); err != nil {
		return err
	}
	return c.R.Run(ctx, "gcloud", "storage", "buckets", "update", bucket, "--versioning")
}
