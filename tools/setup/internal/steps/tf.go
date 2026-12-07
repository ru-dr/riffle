package steps

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
	"github.com/ru-dr/riffle/tools/setup/internal/tfplan"
)

// tfDir is a Terraform root relative to the repository root ("platform", "bootstrap").
func tfDir(root string) string { return "infra/terraform/envs/" + root }

// tfParallelism caps Terraform's concurrent operations: its default of 10 creates the platform's service
// accounts fast enough to hit Google's per-minute IAM quota (429 rateLimitExceeded).
const tfParallelism = "-parallelism=4"

// tfRetries is how many times an apply stopped by a Google API rate limit is planned and applied again;
// tfRetryWait is the first wait, doubled each time (variables so tests can shorten them).
var (
	tfRetries   = 4
	tfRetryWait = 90 * time.Second
)

// rateLimitRE matches Google API errors that clear by themselves after a wait: per-minute quotas, not hard limits.
var rateLimitRE = regexp.MustCompile(`(?i)Error 429|rateLimitExceeded|RATE_LIMIT_EXCEEDED|Quota exceeded for quota metric .* per minute`)

// rateLimited reports whether Terraform output shows a Google API rate limit.
func rateLimited(out string) bool { return rateLimitRE.MatchString(out) }

// tfApply ports setup.sh's tf_apply: init with backend.hcl, plan to a file, show a summary of the plan,
// ask, then apply that exact plan. A plan without changes is not applied and not asked about.
// An apply stopped by a Google rate limit waits, plans what is left and applies it, without asking again.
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
		return c.R.Run(ctx, "terraform", chdir, "apply", "-input=false", tfParallelism, "tfplan")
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
	wait := tfRetryWait
	for attempt := 1; ; attempt++ {
		out, err := c.R.RunTee(ctx, "terraform", chdir, "apply", "-input=false", tfParallelism, "tfplan")
		if err == nil {
			return nil
		}
		if attempt > tfRetries || !rateLimited(out) {
			return err
		}
		c.UI.Warn(fmt.Sprintf("a Google API rate limit (429) stopped the apply; waiting %s, then applying the rest (retry %d of %d)", wait, attempt, tfRetries))
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
		wait *= 2
		// The part that was applied changed the state, so the saved plan is stale: plan what is left.
		if err := c.R.Run(ctx, "terraform", chdir, "plan", "-input=false", "-out=tfplan"); err != nil {
			return err
		}
	}
}

// storeAnswers saves the answers to .riffle/setup.env (0600); setup.sh's save_answers, which skips dry runs.
func storeAnswers(c *core.Ctx) error {
	if c.DryRun {
		return nil
	}
	return c.A.Save(filepath.Join(c.Dir, "setup.env"))
}
