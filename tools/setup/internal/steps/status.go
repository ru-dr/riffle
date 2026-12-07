package steps

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// answerKeys is setup.sh's KEYS: the order saved answers are shown in.
var answerKeys = []string{"GCP_PROJECT", "GCP_REGION", "ENVIRONMENT", "STATE_BUCKET", "PROTECT", "HIGH_AVAILABILITY",
	"ALERT_EMAILS", "GITHUB_REPO", "ARGO_REVISION", "PUBLIC_HOST", "GITHUB_APP_MODE", "GITHUB_APP_OWNER", "GITHUB_APP_NAME",
	"MANIFEST_PORT", "GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET",
	"GITHUB_APP_PRIVATE_KEY_FILE", "GITHUB_APP_HTML_URL", "LLM_ENABLED", "LLM_PROVIDER", "LLM_MODEL", "LLM_BASE_URL",
	"LLM_FALLBACK_MODELS", "LLM_API_KEY", "IMAGE_TAG", "IMAGES_RUN_ID", "DATASET_FILE", "FIRST_MODEL_JOB"}

// answerLines are the saved answers as shown to the user: secrets hidden, bookkeeping keys left out.
func answerLines(a core.Answers) []string {
	var lines []string
	for _, k := range answerKeys {
		v := a.Get(k)
		if v == "" || k == "IMAGES_RUN_ID" || k == "FIRST_MODEL_JOB" || k == "GITHUB_APP_HTML_URL" {
			continue
		}
		if core.SecretKeys[k] {
			v = "(set, hidden)"
		}
		lines = append(lines, fmt.Sprintf("%-28s %s", k, v))
	}
	return lines
}

func planLines(steps []core.Step, st *core.State) []string {
	var lines []string
	for i, s := range steps {
		mark := "[  ]"
		if st.Done(s.ID) {
			mark = "[ok]"
		}
		t := s.Title
		if s.Estimate != "" {
			t += " (" + s.Estimate + ")"
		}
		lines = append(lines, fmt.Sprintf("  %s [%d/%d] %s", mark, i+1, len(steps), t))
	}
	return lines
}

// savedIngressIP reads ingress_ip from .riffle/platform-outputs.json (terraform output -json), if present.
func savedIngressIP(dir string) string {
	b, err := os.ReadFile(filepath.Join(dir, "platform-outputs.json"))
	if err != nil {
		return ""
	}
	var m map[string]struct{ Value any }
	if json.Unmarshal(b, &m) != nil {
		return ""
	}
	s, _ := m["ingress_ip"].Value.(string)
	return s
}

func statusHeading(ui core.UI, s string) {
	ui.Info("")
	ui.Info(s)
}

// Status shows the steps done, the saved answers, the addresses and, when kubectl points at the cluster,
// the Argo CD applications. It changes nothing.
func Status(ctx context.Context, c *core.Ctx) error {
	a := c.A
	statusHeading(c.UI, "Cloud steps")
	for _, l := range planLines(Cloud(), core.LoadState(filepath.Join(c.Dir, "state.cloud"))) {
		c.UI.Info(l)
	}
	if lines := answerLines(a); len(lines) > 0 {
		statusHeading(c.UI, "Saved answers (.riffle/setup.env)")
		for _, l := range lines {
			c.UI.Info("  " + l)
		}
	} else {
		c.UI.Info("no saved answers yet: run ./setup.sh cloud")
	}
	env := a.Get("ENVIRONMENT")
	if ip := savedIngressIP(c.Dir); ip != "" && env != "" {
		ad := addrsFor(a.Get("PUBLIC_HOST"), ip)
		statusHeading(c.UI, "Addresses")
		c.UI.Info("  Dashboard  " + ad.AppBaseURL)
		c.UI.Info("  Webhook    " + ad.WebhookURL)
		if slug := a.Get("GITHUB_APP_SLUG"); slug != "" {
			c.UI.Info("  App        https://github.com/apps/" + slug)
		}
	}
	if env != "" && core.Have("kubectl") {
		kctx, _ := c.R.Read(ctx, "kubectl", "config", "current-context")
		if strings.HasSuffix(kctx, "riffle-"+env) {
			statusHeading(c.UI, "Argo CD applications ("+kctx+")")
			out, _ := c.R.Read(ctx, "kubectl", "--request-timeout=10s", "-n", "argocd", "get", "applications.argoproj.io",
				"-o", `jsonpath={range .items[*]}{.metadata.name}{","}{.status.sync.status}{","}{.status.health.status}{"\n"}{end}`)
			if apps := parseApps(out, ","); len(apps) > 0 {
				c.UI.Info(fmt.Sprintf("    %-26s%-26s%-26s", "Application", "Sync", "Health"))
				for _, ap := range apps {
					c.UI.Info(fmt.Sprintf("    %-26s%-26s%-26s", ap.Name, ap.Sync, ap.Health))
				}
			} else {
				c.UI.Warn("the cluster did not answer (refresh credentials: ./setup.sh cloud --from credentials)")
			}
		} else {
			c.UI.Info("kubectl is not pointed at riffle-" + env + "; the cluster is not queried")
		}
	}
	statusHeading(c.UI, "Local steps")
	for _, l := range planLines(Local(), core.LoadState(filepath.Join(c.Dir, "state.local"))) {
		c.UI.Info(l)
	}
	if _, err := os.Stat(filepath.Join(c.Root, ".env")); err == nil {
		c.UI.Info(".env exists; 'make ps' shows the local stack")
	}
	return nil
}

// Destroy prints the teardown commands, in order. Nothing is run.
func Destroy(ctx context.Context, c *core.Ctx) error {
	for _, l := range destroyLines(c.A) {
		c.UI.Info(l)
	}
	return nil
}

func destroyLines(a core.Answers) []string {
	env := orDefault(a.Get("ENVIRONMENT"), "<environment>")
	project := orDefault(a.Get("GCP_PROJECT"), "<project>")
	region := orDefault(a.Get("GCP_REGION"), "<region>")
	bucket := orDefault(a.Get("STATE_BUCKET"), "<state bucket>")
	const tf = "infra/terraform/envs"
	return []string{
		"Teardown (nothing is run)",
		"Deleting the cluster's load balancer first matters: GKE made it from the Gateway, not Terraform, and it holds",
		"the reserved IP and the network. Turn deletion protection off first if you chose it (PROTECT=yes).",
		"",
		"  # 1. Stop Argo CD from recreating things, then delete the Gateway so GKE removes the load balancer",
		"  gcloud container clusters get-credentials riffle-" + env + " --region " + region + " --project " + project + " --dns-endpoint",
		`  kubectl -n argocd patch application riffle-root --type merge -p '{"spec":{"syncPolicy":null}}'`,
		"  kubectl -n argocd delete applications.argoproj.io --all --cascade=orphan",
		"  kubectl -n riffle-gateway delete gateway riffle --wait   # wait until the load balancer is gone",
		"",
		"  # 2. Argo CD and the in-cluster settings, then the platform",
		"  terraform -chdir=" + tf + "/bootstrap destroy",
		"  # PROTECT=yes: set the *_deletion_protection values to false and storage_force_destroy to true in",
		"  # " + tf + "/platform/terraform.tfvars, terraform apply, then:",
		"  terraform -chdir=" + tf + "/platform destroy",
		"",
		"  # 3. Optional: the state bucket, the GitHub App and the local answers",
		"  gcloud storage rm -r gs://" + bucket,
		"  # delete the App in its settings on GitHub; then: rm -rf .riffle",
	}
}
