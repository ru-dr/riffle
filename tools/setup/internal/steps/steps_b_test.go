package steps

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// fakeUIB records what a step shows; Confirm answers yes.
type fakeUIB struct {
	cmds, infos, oks, warns, asked []string
}

func (u *fakeUIB) Info(m string)    { u.infos = append(u.infos, m) }
func (u *fakeUIB) Warn(m string)    { u.warns = append(u.warns, m) }
func (u *fakeUIB) OK(m string)      { u.oks = append(u.oks, m) }
func (u *fakeUIB) Command(m string) { u.cmds = append(u.cmds, m) }
func (u *fakeUIB) Confirm(q string) (bool, error) {
	u.asked = append(u.asked, q)
	return true, nil
}
func (u *fakeUIB) Ask(string, []core.Field) error { return nil }
func (u *fakeUIB) Log() io.Writer                 { return io.Discard }

func ctxB(t *testing.T, dry bool, a core.Answers) (*core.Ctx, *fakeUIB) {
	t.Helper()
	ui := &fakeUIB{}
	root := t.TempDir()
	dir := filepath.Join(root, ".riffle")
	base := core.Answers{"GCP_PROJECT": "acme-riffle", "ENVIRONMENT": "prod", "GITHUB_REPO": "acme/riffle", "ARGO_REVISION": "main"}
	for k, v := range a {
		base[k] = v
	}
	return &core.Ctx{Root: root, Dir: dir, A: base, UI: ui, DryRun: dry, Yes: true,
		R: &core.Runner{Root: root, DryRun: dry, UI: ui}, TF: map[string]map[string]any{}}, ui
}

func wantCmds(t *testing.T, got []string, want ...string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("commands:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("command %d:\n got %s\nwant %s", i, got[i], want[i])
		}
	}
}

func TestTFApplyDryRun(t *testing.T) {
	c, ui := ctxB(t, true, nil)
	if err := tfApply(context.Background(), c, "bootstrap"); err != nil {
		t.Fatal(err)
	}
	wantCmds(t, ui.cmds,
		"terraform -chdir=infra/terraform/envs/bootstrap init -input=false -backend-config=backend.hcl",
		"terraform -chdir=infra/terraform/envs/bootstrap plan -input=false -out=tfplan",
		"terraform -chdir=infra/terraform/envs/bootstrap show -json tfplan",
		"terraform -chdir=infra/terraform/envs/bootstrap apply -input=false -parallelism=4 tfplan")
	if len(ui.asked) != 1 || ui.asked[0] != "Apply this plan to acme-riffle?" {
		t.Errorf("asked %q", ui.asked)
	}
}

func TestPlatformDryRun(t *testing.T) {
	c, ui := ctxB(t, true, nil)
	if err := Platform(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	if len(ui.cmds) != 4 || len(ui.oks) != 1 || ui.oks[0] != "load balancer IP <ingress_ip>" {
		t.Errorf("cmds %q oks %q", ui.cmds, ui.oks)
	}
}

func TestSecretsDryRunHidesValues(t *testing.T) {
	c, ui := ctxB(t, true, core.Answers{"GITHUB_CLIENT_SECRET": "s3cret", "LLM_API_KEY": "sk-xyz"})
	if err := Secrets(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	add := func(id string) string {
		return "gcloud secrets versions add " + id + " --project acme-riffle --data-file=-  < (hidden)"
	}
	wantCmds(t, ui.cmds,
		"terraform -chdir=infra/terraform/envs/platform output -json   # secrets_to_fill_by_hand",
		add("riffle-prod-github-app-client-secret"),
		add("riffle-prod-github-app-private-key"),
		add("riffle-prod-llm-api-key"))
	for _, s := range ui.cmds {
		if strings.Contains(s, "s3cret") || strings.Contains(s, "sk-xyz") {
			t.Errorf("secret shown: %s", s)
		}
	}
}

func TestWebhookDryRun(t *testing.T) {
	c, ui := ctxB(t, true, core.Answers{"PUBLIC_HOST": "riffle.example.com", "GITHUB_APP_ID": "42"})
	if err := Webhook(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	wantCmds(t, ui.cmds,
		"gcloud secrets versions access latest --secret <secrets.github-webhook-secret> --project acme-riffle   # kept in memory",
		"PATCH https://api.github.com/app/hook/config (App 42): url http://riffle.example.com/webhook, secret from <secrets.github-webhook-secret>")
}

func TestRepoVarsDryRun(t *testing.T) {
	c, ui := ctxB(t, true, nil)
	c.TF["platform"] = map[string]any{
		"github_actions": map[string]any{"workload_identity_provider": "projects/1/wip", "ci_images_service_account": "ci@x.iam"},
		"image_registry": "us-docker.pkg.dev/acme/riffle",
	}
	if err := RepoVars(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	wantCmds(t, ui.cmds,
		"gh api repos/acme/riffle/actions/permissions --jq .enabled   # turned on when off",
		"gh api repos/acme/riffle/actions/workflows/images.yml --jq .state   # enabled when not active",
		"gh variable set GCP_WORKLOAD_IDENTITY_PROVIDER --repo acme/riffle --body projects/1/wip",
		"gh variable set GCP_CI_IMAGES_SERVICE_ACCOUNT --repo acme/riffle --body ci@x.iam",
		"gh variable set GCP_IMAGE_REGISTRY --repo acme/riffle --body us-docker.pkg.dev/acme/riffle")
	if len(ui.asked) != 1 {
		t.Errorf("asked %q", ui.asked)
	}
}

func TestImages(t *testing.T) {
	t.Run("pinned tag skips the build", func(t *testing.T) {
		c, ui := ctxB(t, false, core.Answers{"IMAGE_TAG": "sha-0123456789ab"})
		if err := Images(context.Background(), c); err != nil {
			t.Fatal(err)
		}
		if len(ui.cmds) != 0 || len(ui.oks) != 1 {
			t.Errorf("cmds %q oks %q", ui.cmds, ui.oks)
		}
	})
	t.Run("dry run", func(t *testing.T) {
		c, ui := ctxB(t, true, nil)
		if err := Images(context.Background(), c); err != nil {
			t.Fatal(err)
		}
		wantCmds(t, ui.cmds,
			"gh api repos/acme/riffle/actions/permissions --jq .enabled   # turned on when off",
			"gh api repos/acme/riffle/actions/workflows/images.yml --jq .state   # enabled when not active",
			"gh workflow run images.yml --repo acme/riffle --ref main",
			"gh run list --repo acme/riffle --workflow images.yml --event workflow_dispatch --branch main --limit 1 --json databaseId,headSha",
			"gh run view <run id> --repo acme/riffle --json status,conclusion",
			"gh run watch '<run id>' --repo acme/riffle --exit-status --interval 30")
		if got := c.A.Get("IMAGE_TAG"); got != "sha-<12 characters of main>" {
			t.Errorf("IMAGE_TAG = %q", got)
		}
	})
}

func TestGitHubAppManifestDryRun(t *testing.T) {
	c, ui := ctxB(t, true, core.Answers{"GITHUB_APP_MODE": "manifest", "GITHUB_APP_NAME": "riffle-acme-prod"})
	if err := GitHubApp(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	wantCmds(t, ui.cmds,
		`create the GitHub App "riffle-acme-prod" from a manifest (base URL http://<ingress_ip>, owner your personal account, callback port 8765)`,
		"write .riffle/github-app.env and .riffle/github-app.pem (0600)")
	if _, err := os.Stat(filepath.Join(c.Dir, "setup.env")); err == nil {
		t.Error("dry run saved the answers")
	}
}

func TestGitHubAppManualStoresCredentials(t *testing.T) {
	c, _ := ctxB(t, false, nil)
	pem := filepath.Join(t.TempDir(), "key.pem")
	if err := os.WriteFile(pem, []byte("-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	c.TF["platform"] = map[string]any{"ingress_ip": "203.0.113.7"}
	for k, v := range map[string]string{"GITHUB_APP_MODE": "manual", "GITHUB_APP_ID": "42", "GITHUB_APP_SLUG": "riffle-acme",
		"GITHUB_CLIENT_ID": "Iv1.abcdef12", "GITHUB_CLIENT_SECRET": "s3cret", "GITHUB_APP_PRIVATE_KEY_FILE": pem} {
		c.A.Set(k, v)
	}
	if err := GitHubApp(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(c.Dir, "github-app.pem")
	for _, f := range []string{dst, filepath.Join(c.Dir, "github-app.env"), filepath.Join(c.Dir, "setup.env")} {
		st, err := os.Stat(f)
		if err != nil {
			t.Fatal(err)
		}
		if st.Mode().Perm() != 0o600 {
			t.Errorf("%s mode %v", f, st.Mode().Perm())
		}
	}
	saved, err := core.LoadAnswers(filepath.Join(c.Dir, "setup.env"))
	if err != nil {
		t.Fatal(err)
	}
	if saved.Get("GITHUB_APP_PRIVATE_KEY_FILE") != dst || saved.Get("GITHUB_APP_ID") != "42" {
		t.Errorf("saved answers %v", saved)
	}
	env, _ := core.LoadAnswers(filepath.Join(c.Dir, "github-app.env"))
	if env.Get("GITHUB_CLIENT_SECRET") != "s3cret" || env.Get("GITHUB_APP_SLUG") != "riffle-acme" {
		t.Errorf("github-app.env %v", env)
	}
}

func TestManualAppSettingsURLs(t *testing.T) {
	got := strings.Join(manualAppSettings("http://riffle.example.com"), "\n")
	for _, want := range []string{"http://riffle.example.com/app\n", "http://riffle.example.com/app/auth/callback", "http://riffle.example.com/app/setup"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q", want)
		}
	}
}
