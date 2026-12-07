package steps

import (
	"bytes"
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// cUI records every line; Confirm answers with confirm.
type cUI struct {
	lines   []string
	cmds    []string
	log     bytes.Buffer
	confirm bool
}

func (u *cUI) Info(m string)                  { u.lines = append(u.lines, "info: "+m) }
func (u *cUI) Warn(m string)                  { u.lines = append(u.lines, "warn: "+m) }
func (u *cUI) OK(m string)                    { u.lines = append(u.lines, "ok: "+m) }
func (u *cUI) Command(m string)               { u.cmds = append(u.cmds, m) }
func (u *cUI) Confirm(string) (bool, error)   { return u.confirm, nil }
func (u *cUI) Ask(string, []core.Field) error { return nil }
func (u *cUI) Log() io.Writer                 { return &u.log }
func (u *cUI) all() string                    { return strings.Join(u.lines, "\n") }
func (u *cUI) commands() string               { return strings.Join(u.cmds, "\n") }

func cAnswers() core.Answers {
	return core.Answers{"GCP_PROJECT": "acme-riffle", "GCP_REGION": "europe-west1", "ENVIRONMENT": "staging",
		"STATE_BUCKET": "acme-tf", "GITHUB_REPO": "acme/riffle", "ARGO_REVISION": "main", "IMAGE_TAG": "sha-0123456789ab",
		"GITHUB_APP_ID": "42", "GITHUB_APP_SLUG": "acme-riffle", "GITHUB_CLIENT_ID": "Iv1.abc", "GITHUB_CLIENT_SECRET": "s3cret",
		"LLM_ENABLED": "no", "LLM_API_KEY": "sk-x"}
}

func cCtx(t *testing.T, root string, dry bool) (*core.Ctx, *cUI) {
	t.Helper()
	u := &cUI{confirm: true}
	if root == "" {
		root = t.TempDir()
	}
	dir := filepath.Join(root, ".riffle")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return &core.Ctx{Root: root, Dir: dir, A: cAnswers(), R: &core.Runner{Root: root, DryRun: dry, UI: u}, UI: u, DryRun: dry}, u
}

func TestConfigEnv(t *testing.T) {
	a := cAnswers()
	got := configEnv(a, "europe-west1-docker.pkg.dev/acme-riffle/riffle", "http://1.2.3.4/app")
	for _, want := range []string{
		"REPO_URL=https://github.com/acme/riffle.git\n", "IMAGE_REGISTRY=europe-west1-docker.pkg.dev/acme-riffle/riffle\n",
		"APP_BASE_URL=http://1.2.3.4/app\n", "LLM_ENABLED=false\n", "LLM_PROVIDER=anthropic\n", "LLM_MODEL=claude-sonnet-5-5\n",
		"LLM_BASE_URL=\n", "LLM_FALLBACK_MODELS=\n",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("config.env lacks %q:\n%s", want, got)
		}
	}
	if strings.Contains(got, "s3cret") || strings.Contains(got, "sk-x") {
		t.Fatal("config.env holds a secret")
	}
	a.Set("LLM_ENABLED", "yes")
	a.Set("LLM_PROVIDER", "openai")
	if got := configEnv(a, "r", "u"); !strings.Contains(got, "LLM_ENABLED=true\n") || !strings.Contains(got, "LLM_PROVIDER=openai\n") {
		t.Fatal(got)
	}
}

func TestManifestsDryRun(t *testing.T) {
	c, u := cCtx(t, "", true)
	if err := Manifests(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(u.commands(), "write infra/config.env") || !strings.Contains(u.commands(), "infra/configure.sh") {
		t.Fatal(u.commands())
	}
	if !strings.Contains(u.log.String(), "IMAGE_REGISTRY=<image_registry>") || !strings.Contains(u.log.String(), "APP_BASE_URL=http://<ingress_ip>/app") {
		t.Fatal(u.log.String())
	}
	if _, err := os.Stat(filepath.Join(c.Root, "infra/config.env")); err == nil {
		t.Fatal("dry run wrote config.env")
	}
}

func TestRemoteMatches(t *testing.T) {
	for _, tc := range []struct {
		url  string
		want bool
	}{
		{"https://github.com/acme/riffle.git", true},
		{"https://github.com/acme/riffle", true},
		{"https://github.com/acme/riffle/", true},
		{"git@github.com:acme/riffle.git", true},
		{"ssh://git@github.com/acme/riffle", true},
		{"https://github.com/other/riffle.git", false},
		{"https://github.com/acme/riffle-old.git", false},
		{"https://gitlab.com/acme/riffle.git", false},
	} {
		if got := remoteMatches(tc.url, "acme/riffle"); got != tc.want {
			t.Errorf("%s: got %v", tc.url, got)
		}
	}
}

func cGitRepo(t *testing.T) string {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	root := t.TempDir()
	for _, args := range [][]string{{"init", "-q", "-b", "main"}, {"remote", "add", "origin", "https://github.com/ru-dr/riffle.git"},
		{"remote", "add", "fork", "git@github.com:acme/riffle.git"}, {"config", "user.name", "T"}, {"config", "user.email", "t@example.com"}} {
		if out, err := exec.Command("git", append([]string{"-C", root}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	return root
}

func TestPushDryRunFindsFork(t *testing.T) {
	c, u := cCtx(t, cGitRepo(t), true)
	if err := Push(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	cmds := u.commands()
	if !strings.Contains(cmds, "git commit -m 'infra: configure Riffle for acme-riffle (staging)' -- infra/k8s") {
		t.Fatal(cmds)
	}
	if !strings.Contains(cmds, "git push fork HEAD:refs/heads/main") {
		t.Fatal(cmds)
	}
}

func TestPushNoRemote(t *testing.T) {
	root := cGitRepo(t)
	c, u := cCtx(t, root, true)
	c.A.Set("GITHUB_REPO", "nobody/else")
	if err := Push(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(u.all(), "showing origin") || !strings.Contains(u.commands(), "git push origin HEAD:refs/heads/main") {
		t.Fatal(u.all(), u.commands())
	}
	c, _ = cCtx(t, root, false)
	c.A.Set("GITHUB_REPO", "nobody/else")
	if err := Push(context.Background(), c); err == nil || !strings.Contains(err.Error(), "git remote add fork https://github.com/nobody/else.git") {
		t.Fatalf("want missing-remote error, got %v", err)
	}
}

func TestPushDeclined(t *testing.T) {
	c, u := cCtx(t, cGitRepo(t), true)
	u.confirm = false
	if err := Push(context.Background(), c); err == nil || !strings.Contains(err.Error(), "--from credentials") {
		t.Fatalf("got %v", err)
	}
	if strings.Contains(u.commands(), "git push") {
		t.Fatal("pushed after a no")
	}
}

func TestCredentialsDryRun(t *testing.T) {
	c, u := cCtx(t, "", true)
	if err := Credentials(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	if want := "gcloud container clusters get-credentials riffle-staging --region europe-west1 --project acme-riffle --dns-endpoint"; u.commands() != want {
		t.Fatal(u.commands())
	}
}

func TestParseAppsAndBadPods(t *testing.T) {
	apps := parseApps("riffle-root Synced Healthy\nintake OutOfSync Progressing\n\n", " ")
	if len(apps) != 2 || healthyCount(apps) != 1 || apps[1].Health != "Progressing" {
		t.Fatalf("%+v", apps)
	}
	if apps := parseApps("a,Synced,Healthy", ","); healthyCount(apps) != 1 {
		t.Fatal(apps)
	}
	pods := `riffle intake-7c9 1/1 Running 0 5m
riffle scorer-1 0/1 Running 2 5m
riffle migrate-x 0/1 Completed 0 9m
observability grafana-0 0/1 CrashLoopBackOff 4 3m
argocd repo-1 1/1 Pending 0 1m`
	got := badPods(pods)
	want := []string{"riffle/scorer-1 Running", "observability/grafana-0 CrashLoopBackOff", "argocd/repo-1 Pending"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("got %v", got)
	}
}

func TestVerifyDryRunSummary(t *testing.T) {
	c, u := cCtx(t, "", true)
	c.A.Set("GITHUB_APP_OWNER", "acme")
	c.A.Set("PUBLIC_HOST", "riffle.acme.dev")
	if err := Verify(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(u.commands(), "curl -fsS -m 5 http://riffle.acme.dev/healthz") {
		t.Fatal(u.commands())
	}
	out := u.all()
	for _, want := range []string{
		"Dashboard       http://riffle.acme.dev/app", "Webhook         http://riffle.acme.dev/webhook",
		"https://github.com/apps/acme-riffle/installations/new",
		"https://github.com/organizations/acme/settings/apps/acme-riffle",
		"kubectl -n argocd port-forward svc/argocd-server 8080:443", "kubectl -n observability port-forward svc/grafana 3000:80",
		"GKE Autopilot riffle-staging", "gs://acme-tf", "Point DNS for riffle.acme.dev at <ingress_ip>",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("summary lacks %q:\n%s", want, out)
		}
	}
}

func TestStatusAndDestroy(t *testing.T) {
	c, u := cCtx(t, "", true)
	os.WriteFile(filepath.Join(c.Dir, "state.cloud"), []byte("preflight\nproject\n"), 0o600)
	os.WriteFile(filepath.Join(c.Dir, "platform-outputs.json"), []byte(`{"ingress_ip":{"value":"34.1.2.3"}}`), 0o600)
	if err := Status(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	out := u.all()
	for _, want := range []string{"[ok] [1/17] Tools and sign-in", "[  ] [6/17] Platform: Terraform (about 25 minutes)",
		"GITHUB_CLIENT_SECRET         (set, hidden)", "Dashboard  http://34.1.2.3/app", "App        https://github.com/apps/acme-riffle",
		"Local steps"} {
		if !strings.Contains(out, want) {
			t.Errorf("status lacks %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "s3cret") || strings.Contains(out, "sk-x") {
		t.Fatal("status shows a secret")
	}
	if len(u.cmds) != 0 {
		t.Fatalf("status ran commands: %v", u.cmds)
	}

	c, u = cCtx(t, "", false)
	if err := Destroy(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	out = u.all()
	if len(u.cmds) != 0 || !strings.Contains(out, "get-credentials riffle-staging --region europe-west1 --project acme-riffle --dns-endpoint") ||
		!strings.Contains(out, "gs://acme-tf") || !strings.Contains(out, "terraform -chdir=infra/terraform/envs/bootstrap destroy") {
		t.Fatal(out)
	}
	if got := strings.Join(destroyLines(core.Answers{}), "\n"); !strings.Contains(got, "riffle-<environment> --region <region> --project <project>") ||
		!strings.Contains(got, "gs://<state bucket>") {
		t.Fatal(got)
	}
}
