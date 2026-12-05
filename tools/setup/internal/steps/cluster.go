package steps

import (
	"context"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// Credentials points kubectl at the cluster through its DNS endpoint.
func Credentials(ctx context.Context, c *core.Ctx) error {
	return c.R.Run(ctx, "gcloud", "container", "clusters", "get-credentials", clusterName(c.A),
		"--region", c.A.Get("GCP_REGION"), "--project", c.A.Get("GCP_PROJECT"), "--dns-endpoint")
}

// ArgoCD applies envs/bootstrap: Argo CD and the in-cluster settings.
func ArgoCD(ctx context.Context, c *core.Ctx) error { return tfApply(ctx, c, "bootstrap") }
