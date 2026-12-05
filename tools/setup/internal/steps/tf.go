package steps

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
	"github.com/ru-dr/riffle/tools/setup/internal/tfplan"
)

// tfDir is a Terraform root relative to the repository root ("platform", "bootstrap").
func tfDir(root string) string { return "infra/terraform/envs/" + root }

// tfApply ports setup.sh's tf_apply: init with backend.hcl, plan to a file, show a summary of the plan,
// ask, then apply that exact plan. A plan without changes is not applied and not asked about.
func tfApply(ctx context.Context, c *core.Ctx, root string) error {
	d := tfDir(root)
	chdir := "-chdir=" + d
	if err := c.R.Run(ctx, "terraform", chdir, "init", "-input=false", "-backend-config=backend.hcl"); err != nil {
		return err
	}
	if err := c.R.Run(ctx, "terraform", chdir, "plan", "-input=false", "-out=tfplan"); err != nil {
		return err
	}
	question := fmt.Sprintf("Apply this plan to %s?", c.A.Get("GCP_PROJECT"))
	if c.DryRun {
		c.UI.Command("terraform " + chdir + " show -json tfplan")
		if _, err := c.UI.Confirm(question); err != nil {
			return err
		}
		return c.R.Run(ctx, "terraform", chdir, "apply", "-input=false", "tfplan")
	}
	planFile := filepath.Join(c.Root, d, "tfplan")
	defer os.Remove(planFile)
	js, err := c.R.Read(ctx, "terraform", chdir, "show", "-json", "tfplan")
	if err != nil {
		return fmt.Errorf("reading the plan: %w", err)
	}
	sum, err := tfplan.Parse([]byte(js))
	if err != nil {
		return fmt.Errorf("reading the plan: %w", err)
	}
	if !sum.HasChanges() {
		c.UI.OK("no changes")
		return nil
	}
	c.UI.Info("Terraform plan for envs/" + root)
	c.UI.Info(sum.String())
	ok, err := c.UI.Confirm(question)
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("stopped before terraform apply; run ./setup.sh cloud to continue")
	}
	return c.R.Run(ctx, "terraform", chdir, "apply", "-input=false", "tfplan")
}

// storeAnswers saves the answers to .riffle/setup.env (0600); setup.sh's save_answers, which skips dry runs.
func storeAnswers(c *core.Ctx) error {
	if c.DryRun {
		return nil
	}
	return c.A.Save(filepath.Join(c.Dir, "setup.env"))
}
