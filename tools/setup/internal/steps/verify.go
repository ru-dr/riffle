package steps

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

const appsJSONPath = `{range .items[*]}{.metadata.name}{" "}{.status.sync.status}{" "}{.status.health.status}{"\n"}{end}`

// Test seams.
var (
	verifyPoll  = 20 * time.Second
	verifyHTTP  = &http.Client{Timeout: 5 * time.Second}
	verifyLimit = func() time.Duration {
		if m, err := strconv.Atoi(os.Getenv("RIFFLE_VERIFY_MINUTES")); err == nil && m > 0 {
			return time.Duration(m) * time.Minute
		}
		return 20 * time.Minute
	}
)

// Verify waits until every Argo CD application is Synced and Healthy (or the time limit passes), checks
// the pods and /healthz, then prints the final summary. Problems are warnings: Argo CD keeps syncing.
func Verify(ctx context.Context, c *core.Ctx) error {
	addrs, err := deployAddrs(ctx, c)
	if err != nil {
		return err
	}
	if c.DryRun {
		c.UI.Command("kubectl -n argocd get applications.argoproj.io -o jsonpath='" + appsJSONPath + "'   # until every one is Synced and Healthy")
		c.UI.Command("kubectl get pods -A --no-headers")
		c.UI.Command("curl -fsS -m 5 " + addrs.Base + "/healthz")
		cloudSummary(c, addrs)
		return nil
	}
	limit := verifyLimit()
	deadline := time.Now().Add(limit)
	var apps []argoApp
	var good int
	for {
		out, _ := c.R.Read(ctx, "kubectl", "-n", "argocd", "get", "applications.argoproj.io", "-o", "jsonpath="+appsJSONPath)
		apps = parseApps(out, " ")
		good = healthyCount(apps)
		if (len(apps) > 0 && good == len(apps)) || !time.Now().Before(deadline) {
			break
		}
		fmt.Fprintf(c.UI.Log(), "  %d/%d applications synced and healthy\n", good, len(apps))
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(verifyPoll):
		}
	}
	for _, a := range apps {
		c.UI.Info(fmt.Sprintf("    %-24s %-10s %s", a.Name, a.Sync, a.Health))
	}
	if len(apps) > 0 && good == len(apps) {
		c.UI.OK(fmt.Sprintf("all %d applications synced and healthy", len(apps)))
	} else {
		c.UI.Warn(fmt.Sprintf("%d of %d applications are healthy after %d minutes; Argo CD keeps syncing. Check again: ./setup.sh cloud --from verify",
			good, len(apps), int(limit.Minutes())))
	}
	pods, _ := c.R.Read(ctx, "kubectl", "get", "pods", "-A", "--no-headers")
	if bad := badPods(pods); len(bad) > 0 {
		c.UI.Warn("pods not ready yet:")
		if len(bad) > 15 {
			bad = bad[:15]
		}
		for _, b := range bad {
			c.UI.Info("    " + b)
		}
	} else {
		c.UI.OK("every pod is ready")
	}
	if healthz(ctx, addrs.Base+"/healthz") {
		c.UI.OK("intake answers on " + addrs.Base + "/healthz")
	} else {
		c.UI.Warn(addrs.Base + "/healthz does not answer yet (the load balancer takes up to 10 minutes after the Gateway syncs)")
	}
	cloudSummary(c, addrs)
	return nil
}

type argoApp struct{ Name, Sync, Health string }

// parseApps reads "name<sep>sync<sep>health" lines.
func parseApps(out, sep string) []argoApp {
	var apps []argoApp
	for _, l := range strings.Split(out, "\n") {
		if strings.TrimSpace(l) == "" {
			continue
		}
		f := strings.Split(strings.TrimSpace(l), sep)
		for len(f) < 3 {
			f = append(f, "")
		}
		apps = append(apps, argoApp{Name: f[0], Sync: f[1], Health: f[2]})
	}
	return apps
}

func healthyCount(apps []argoApp) int {
	n := 0
	for _, a := range apps {
		if a.Sync == "Synced" && a.Health == "Healthy" {
			n++
		}
	}
	return n
}

// badPods lists "namespace/name STATUS" for pods that are neither Completed nor Running with every container ready
// (`kubectl get pods -A --no-headers` columns: NAMESPACE NAME READY STATUS ...).
func badPods(out string) []string {
	var bad []string
	for _, l := range strings.Split(out, "\n") {
		f := strings.Fields(l)
		if len(f) < 4 {
			continue
		}
		ready, _, _ := strings.Cut(f[2], "/")
		_, want, _ := strings.Cut(f[2], "/")
		st := f[3]
		if (st != "Running" && st != "Completed") || (st == "Running" && ready != want) {
			bad = append(bad, f[0]+"/"+f[1]+" "+st)
		}
	}
	return bad
}

func healthz(ctx context.Context, url string) bool {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return false
	}
	resp, err := verifyHTTP.Do(req)
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode < 400
}

// cloudSummary is setup.sh's summary_cloud.
func cloudSummary(c *core.Ctx, addrs cloudAddrs) {
	a := c.A
	slug := a.Get("GITHUB_APP_SLUG")
	settings := "https://github.com/settings/apps/" + slug
	if o := a.Get("GITHUB_APP_OWNER"); o != "" {
		settings = "https://github.com/organizations/" + o + "/settings/apps/" + slug
	}
	install := "https://github.com/apps/" + slug + "/installations/new"
	model := "  2. Register a first model; until then every PR is shown unranked (README.md, 'Model training')."
	if a.Get("DATASET_FILE") != "" {
		model = "  2. Global model: trained from " + filepath.Base(a.Get("DATASET_FILE")) + " by the first-model step (its result is above); " +
			"global-training retrains it every Sunday."
	}
	c.UI.OK(fmt.Sprintf("Riffle is deployed to %s (%s, %s)", a.Get("GCP_PROJECT"), a.Get("ENVIRONMENT"), a.Get("GCP_REGION")))
	for _, l := range []string{
		"Dashboard       " + addrs.AppBaseURL,
		"Webhook         " + addrs.WebhookURL,
		"Install the App " + install,
		"App settings    " + settings,
		"Argo CD UI      kubectl -n argocd port-forward svc/argocd-server 8080:443",
		"Grafana         kubectl -n observability port-forward svc/grafana 3000:80",
		"",
		"Created: GKE Autopilot " + clusterName(a) + ", Cloud SQL, Memorystore, Pub/Sub, buckets, KMS,",
		"Secret Manager, Artifact Registry, Cloud Armor, Argo CD; state in gs://" + a.Get("STATE_BUCKET"),
		"",
		"Next steps",
		"  1. Install the App on the repositories to rank: " + install,
		model,
		"  3. Sign in to the dashboard at " + addrs.AppBaseURL + " and pick per-repository settings.",
		"  4. Optional: upload .github/assets/app-logo.png as the App's logo (" + settings + ", Display information);",
		"     a manifest cannot set one, so the App shows GitHub's generated image until then.",
	} {
		c.UI.Info(l)
	}
	if h := a.Get("PUBLIC_HOST"); h != "" {
		c.UI.Info("  4. Point DNS for " + h + " at " + addrs.IngressIP + " (an A record) if you have not yet.")
	}
	c.UI.Info("")
	c.UI.Info("  Rerun or resume:  ./setup.sh cloud            Redeploy a new build: ./setup.sh cloud --from images")
	c.UI.Info("  Teardown:         ./setup.sh destroy          Answers and logs:     .riffle/ (holds secrets)")
}
