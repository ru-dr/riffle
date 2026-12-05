package steps

import (
	"context"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// cloudAddrs are the derived addresses setup.sh's load_outputs computes: the public base (PUBLIC_HOST,
// else the ingress IP), the dashboard and the webhook.
type cloudAddrs struct {
	IngressIP, Base, AppBaseURL, WebhookURL string
}

func deployAddrs(ctx context.Context, c *core.Ctx) (cloudAddrs, error) {
	ip, err := c.TFString(ctx, "platform", "ingress_ip")
	if err != nil {
		return cloudAddrs{}, err
	}
	return addrsFor(c.A.Get("PUBLIC_HOST"), ip), nil
}

func addrsFor(publicHost, ingressIP string) cloudAddrs {
	host := publicHost
	if host == "" {
		host = ingressIP
	}
	base := "http://" + host
	return cloudAddrs{IngressIP: ingressIP, Base: base, AppBaseURL: base + "/app", WebhookURL: base + "/webhook"}
}

func repoURL(a core.Answers) string { return "https://github.com/" + a.Get("GITHUB_REPO") + ".git" }

func clusterName(a core.Answers) string { return "riffle-" + a.Get("ENVIRONMENT") }

func orDefault(v, d string) string {
	if v == "" {
		return d
	}
	return v
}
