package steps

import (
	"context"
	"fmt"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
	"github.com/ru-dr/riffle/tools/setup/internal/ghapp"
)

// Webhook points the App's webhook at <public base>/webhook with the secret Terraform generated.
func Webhook(ctx context.Context, c *core.Ctx) error {
	addrs, err := deployAddrs(ctx, c)
	if err != nil {
		return err
	}
	base := addrs.Base
	url := base + "/webhook"
	id, err := c.TFString(ctx, "platform", "secrets.github-webhook-secret")
	if err != nil {
		return err
	}
	project := c.A.Get("GCP_PROJECT")
	if c.DryRun {
		c.UI.Command("gcloud secrets versions access latest --secret " + id + " --project " + project + "   # kept in memory")
		c.UI.Command("PATCH https://api.github.com/app/hook/config (App " + c.A.Get("GITHUB_APP_ID") + "): url " + url + ", secret from " + id)
		return nil
	}
	secret, err := c.R.Read(ctx, "gcloud", "secrets", "versions", "access", "latest", "--secret", id, "--project", project)
	if err != nil {
		return fmt.Errorf("reading %s: %w", id, err)
	}
	c.UI.Command("PATCH https://api.github.com/app/hook/config: url " + url + ", secret (hidden)")
	if err := ghapp.UpdateHook(ctx, c.A.Get("GITHUB_APP_ID"), c.A.Get("GITHUB_APP_PRIVATE_KEY_FILE"), url, secret); err != nil {
		return fmt.Errorf("pointing the App's webhook at %s: %w", url, err)
	}
	c.UI.OK("the App's webhook points at " + url + " with Terraform's secret")
	return nil
}
