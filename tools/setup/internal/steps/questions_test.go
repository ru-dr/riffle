package steps

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// questionsUI is a fake core.UI that records everything.
type questionsUI struct {
	lines []string
	log   bytes.Buffer
}

func (u *questionsUI) Info(m string)                  { u.lines = append(u.lines, "info "+m) }
func (u *questionsUI) Warn(m string)                  { u.lines = append(u.lines, "warn "+m) }
func (u *questionsUI) OK(m string)                    { u.lines = append(u.lines, "ok "+m) }
func (u *questionsUI) Command(m string)               { u.lines = append(u.lines, "$ "+m) }
func (u *questionsUI) Confirm(string) (bool, error)   { return true, nil }
func (u *questionsUI) Ask(string, []core.Field) error { return nil }
func (u *questionsUI) Log() io.Writer                 { return &u.log }

func TestValidators(t *testing.T) {
	cases := []struct {
		name string
		f    func(string) error
		ok   []string
		bad  []string
	}{
		{"project", VProject, []string{"my-proj-1", "abcdef"}, []string{"", "Abcdef", "abc", "my-proj-", "1abcdef"}},
		{"region", VRegion, []string{"us-central1", "europe-west1"}, []string{"us", "us-central"}},
		{"env", VEnv, []string{"prod", "staging"}, []string{"dev", ""}},
		{"bucket", VBucket, []string{"p-riffle-tfstate", "a.b_c"}, []string{"ab", "-ab", "AB1"}},
		{"repo", VRepo, []string{"me/riffle", "my-org/ri.ffle"}, []string{"riffle", "a/b/c", ""}},
		{"branch", VBranch, []string{"main", "dev"}, []string{"master", ""}},
		{"host", VHostOpt, []string{"", "riffle.example.com"}, []string{"http://riffle.example.com", "riffle"}},
		{"emails", VEmails, []string{"", "a@b.c", "a@b.c,d@e.f"}, []string{"a@b.c, d@e.f", "nope"}},
		{"owner", VOwnerOpt, []string{"", "my-org"}, []string{"my org", "a/b"}},
		{"app name", VAppName, []string{"riffle-proj-prod", "Riffle App"}, []string{"", "-x", strings.Repeat("a", 35)}},
		{"app id", VAppID, []string{"123456"}, []string{"", "12a"}},
		{"slug", VSlug, []string{"riffle-app"}, []string{"Riffle", "-x"}},
		{"client id", VClientID, []string{"Iv23liexample000000"}, []string{"short", ""}},
		{"secret", VSecret, []string{"abc123"}, []string{"", "a b", "a'b"}},
		{"model", VModel, []string{"claude-sonnet-5-5"}, []string{"", "a b"}},
		{"models", VModels, []string{"", "a,b"}, []string{"a, b"}},
		{"url", VURL, []string{"https://api.example.com/v1", "http://x"}, []string{"api.example.com", ""}},
		{"tag", VTag, []string{"sha-0123456789ab"}, []string{"sha-0123", "0123456789ab", "sha-0123456789AB"}},
		{"port", VPort, []string{"8765", "65535"}, []string{"80", "abcd"}},
	}
	for _, tc := range cases {
		for _, v := range tc.ok {
			if err := tc.f(v); err != nil {
				t.Errorf("%s: %q should pass: %v", tc.name, v, err)
			}
		}
		for _, v := range tc.bad {
			if tc.f(v) == nil {
				t.Errorf("%s: %q should fail", tc.name, v)
			}
		}
	}
}

func TestVPEM(t *testing.T) {
	d := t.TempDir()
	good := filepath.Join(d, "k.pem")
	bad := filepath.Join(d, "x.txt")
	os.WriteFile(good, []byte("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n"), 0o600)
	os.WriteFile(bad, []byte("hello"), 0o600)
	if err := VPEM(good); err != nil {
		t.Errorf("good pem: %v", err)
	}
	if VPEM(bad) == nil || VPEM(filepath.Join(d, "missing")) == nil {
		t.Error("bad or missing pem should fail")
	}
}

func TestOriginRepo(t *testing.T) {
	for in, want := range map[string]string{
		"https://github.com/me/riffle.git": "me/riffle",
		"https://tok@github.com/me/riffle": "me/riffle",
		"git@github.com:me/riffle.git":     "me/riffle",
		"ssh://git@github.com/me/riffle/":  "me/riffle",
	} {
		if got := OriginRepo(in); got != want {
			t.Errorf("OriginRepo(%q) = %q, want %q", in, got, want)
		}
	}
}

func asked(a core.Answers) []string {
	var keys []string
	for _, s := range CloudQuestions() {
		for _, f := range s.Fields {
			if f.When == nil || f.When(a) {
				keys = append(keys, f.Key)
			}
		}
	}
	return strings.Fields(strings.Join(keys, " "))
}

func TestWhenConditions(t *testing.T) {
	has := func(keys []string, k string) bool {
		for _, x := range keys {
			if x == k {
				return true
			}
		}
		return false
	}
	man := asked(core.Answers{"GITHUB_APP_MODE": "manifest", "LLM_ENABLED": "no"})
	for _, k := range []string{"GITHUB_APP_OWNER", "GITHUB_APP_NAME", "MANIFEST_PORT"} {
		if !has(man, k) {
			t.Errorf("manifest mode should ask %s", k)
		}
	}
	for _, k := range []string{"GITHUB_APP_ID", "GITHUB_CLIENT_SECRET", "LLM_PROVIDER", "LLM_API_KEY", "IMAGE_TAG"} {
		if has(man, k) {
			t.Errorf("manifest mode, no LLM, should not ask %s", k)
		}
	}
	manual := asked(core.Answers{"GITHUB_APP_MODE": "manual", "LLM_ENABLED": "yes", "LLM_PROVIDER": "anthropic"})
	for _, k := range []string{"GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY_FILE", "LLM_MODEL", "LLM_API_KEY"} {
		if !has(manual, k) {
			t.Errorf("manual mode with anthropic should ask %s", k)
		}
	}
	if has(manual, "GITHUB_APP_NAME") || has(manual, "LLM_BASE_URL") || has(manual, "LLM_FALLBACK_MODELS") {
		t.Error("manual+anthropic should not ask the manifest keys or the base URL")
	}
	oa := asked(core.Answers{"LLM_ENABLED": "yes", "LLM_PROVIDER": "openai_compatible"})
	if !has(oa, "LLM_BASE_URL") || !has(oa, "LLM_FALLBACK_MODELS") {
		t.Error("openai_compatible should ask the base URL and fallback models")
	}
}

func TestEveryExampleKeyIsAQuestion(t *testing.T) {
	keys := map[string]bool{}
	for _, s := range CloudQuestions() {
		for _, f := range s.Fields {
			keys[f.Key] = true
		}
	}
	b, err := os.ReadFile("../../../../infra/setup/answers.example.env")
	if err != nil {
		t.Skip("answers.example.env not found:", err)
	}
	for _, l := range strings.Split(string(b), "\n") {
		l = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(l), "# "))
		k, _, ok := strings.Cut(l, "=")
		if !ok || k == "" || strings.ToUpper(k) != k || strings.ContainsAny(k, " :") {
			continue
		}
		if !keys[k] {
			t.Errorf("%s from answers.example.env has no question", k)
		}
	}
}

func TestCheckAnswersDefaults(t *testing.T) {
	a := core.Answers{"GCP_PROJECT": "my-proj-1", "GITHUB_REPO": "me/riffle", "LLM_ENABLED": "no"}
	if bad := CheckAnswers(a, CloudQuestions()); len(bad) != 0 {
		t.Fatalf("unexpected problems: %v", bad)
	}
	want := map[string]string{
		"GCP_REGION": "us-central1", "ENVIRONMENT": "prod", "STATE_BUCKET": "my-proj-1-riffle-tfstate",
		"PROTECT": "yes", "HIGH_AVAILABILITY": "no", "ARGO_REVISION": "main", "GITHUB_APP_MODE": "manifest",
		"GITHUB_APP_NAME": "riffle-my-proj-1-prod", "MANIFEST_PORT": "8765",
	}
	for k, v := range want {
		if a.Get(k) != v {
			t.Errorf("%s = %q, want %q", k, a.Get(k), v)
		}
	}
	if a.Has("LLM_PROVIDER") || a.Has("IMAGE_TAG") {
		t.Error("LLM and IMAGE_TAG defaults should not be filled when not asked")
	}
}

func TestCheckAnswersStagingAndLongProject(t *testing.T) {
	a := core.Answers{"GCP_PROJECT": "a-very-long-project-name-12", "ENVIRONMENT": "staging", "GITHUB_REPO": "me/riffle"}
	CheckAnswers(a, CloudQuestions())
	if a.Get("PROTECT") != "no" {
		t.Errorf("staging PROTECT default = %q, want no", a.Get("PROTECT"))
	}
	if got := a.Get("GITHUB_APP_NAME"); got != "riffle-a-very-long-project-staging" {
		t.Errorf("app name = %q", got)
	}
}

func TestCheckAnswersReportsMissingAndInvalid(t *testing.T) {
	a := core.Answers{
		"GCP_PROJECT": "BAD", "GITHUB_REPO": "me/riffle", "GITHUB_APP_MODE": "manual", "GITHUB_APP_ID": "x",
		"LLM_ENABLED": "yes", "LLM_PROVIDER": "openai_compatible", "IMAGE_TAG": "latest", "ENVIRONMENT": "dev",
	}
	bad := strings.Join(CheckAnswers(a, CloudQuestions()), "\n")
	for _, want := range []string{
		"GCP_PROJECT: a project id", "ENVIRONMENT: staging or prod", "GITHUB_APP_ID: the App ID",
		"GITHUB_APP_SLUG: missing", "GITHUB_CLIENT_SECRET: missing", "GITHUB_APP_PRIVATE_KEY_FILE: missing",
		"LLM_BASE_URL: missing", "LLM_MODEL: missing", "LLM_API_KEY: missing", "IMAGE_TAG: an image tag",
	} {
		if !strings.Contains(bad, want) {
			t.Errorf("missing problem %q in:\n%s", want, bad)
		}
	}
	if strings.Contains(bad, "LLM_FALLBACK_MODELS") || strings.Contains(bad, "GITHUB_APP_NAME") {
		t.Errorf("optional or unasked keys reported:\n%s", bad)
	}
}

func TestConfigDryRun(t *testing.T) {
	ui := &questionsUI{}
	root := t.TempDir()
	a := core.Answers{
		"GCP_PROJECT": "my-proj-1", "GCP_REGION": "europe-west1", "ENVIRONMENT": "staging",
		"STATE_BUCKET": "my-proj-1-riffle-tfstate", "PROTECT": "no", "HIGH_AVAILABILITY": "yes",
		"ALERT_EMAILS": "a@b.c,d@e.f", "GITHUB_REPO": "me/riffle", "ARGO_REVISION": "dev",
	}
	c := &core.Ctx{Root: root, A: a, UI: ui, DryRun: true, R: &core.Runner{Root: root, DryRun: true, UI: ui}}
	if err := Config(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	if entries, _ := os.ReadDir(root); len(entries) != 0 {
		t.Error("dry run wrote files")
	}
	cmds := strings.Join(ui.lines, "\n")
	for _, f := range []string{"platform/backend.hcl", "platform/terraform.tfvars", "bootstrap/backend.hcl", "bootstrap/terraform.tfvars"} {
		if !strings.Contains(cmds, "$ write infra/terraform/envs/"+f) {
			t.Errorf("no write shown for %s", f)
		}
	}
	log := ui.log.String()
	for _, want := range []string{
		`prefix = "riffle/staging/platform"`,
		`alert_emails      = ["a@b.c", "d@e.f"]`,
		`cluster_deletion_protection = false`,
		`storage_force_destroy       = true`,
		`db_availability_type        = "REGIONAL"`,
		`redis_tier                  = "STANDARD_HA"`,
		`cluster_name          = "riffle-staging"`,
		`git_repo_url          = "https://github.com/me/riffle.git"`,
		`git_revision          = "dev"`,
		`prefix = "riffle/staging/bootstrap"`,
	} {
		if !strings.Contains(log, want) {
			t.Errorf("dry run output lacks %q", want)
		}
	}
}

func TestConfigWritesFiles(t *testing.T) {
	ui := &questionsUI{}
	root := t.TempDir()
	a := core.Answers{
		"GCP_PROJECT": "my-proj-1", "GCP_REGION": "us-central1", "ENVIRONMENT": "prod",
		"STATE_BUCKET": "b-tfstate", "PROTECT": "yes", "HIGH_AVAILABILITY": "no",
		"GITHUB_REPO": "me/riffle", "ARGO_REVISION": "main",
	}
	c := &core.Ctx{Root: root, A: a, UI: ui, R: &core.Runner{Root: root, UI: ui}}
	if err := Config(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(root, "infra/terraform/envs/platform/terraform.tfvars"))
	if err != nil {
		t.Fatal(err)
	}
	want := `# Written by riffle-setup from .riffle/setup.env. Nothing here is secret.
project_id        = "my-proj-1"
region            = "us-central1"
environment       = "prod"
github_repository = "me/riffle"
state_bucket      = "b-tfstate"
alert_emails      = []

cluster_deletion_protection = true
db_deletion_protection      = true
redis_deletion_protection   = true
storage_force_destroy       = false
db_availability_type        = "ZONAL"
redis_tier                  = "BASIC"
`
	if string(got) != want {
		t.Errorf("platform tfvars:\n%s\nwant:\n%s", got, want)
	}
	be, _ := os.ReadFile(filepath.Join(root, "infra/terraform/envs/bootstrap/backend.hcl"))
	if string(be) != "# Written by riffle-setup\nbucket = \"b-tfstate\"\nprefix = \"riffle/prod/bootstrap\"\n" {
		t.Errorf("bootstrap backend.hcl:\n%s", be)
	}
	if st, _ := os.Stat(filepath.Join(root, "infra/terraform/envs/platform/backend.hcl")); st == nil || st.Mode().Perm() != 0o644 {
		t.Error("backend.hcl should be 0644")
	}
}

func TestNormalizeAnswers(t *testing.T) {
	d := t.TempDir()
	pem := filepath.Join(d, "k.pem")
	os.WriteFile(pem, []byte("x"), 0o600)
	wd, _ := os.Getwd()
	defer os.Chdir(wd)
	os.Chdir(d)
	a := core.Answers{"GITHUB_APP_MODE": "manual", "GITHUB_APP_PRIVATE_KEY_FILE": "k.pem",
		"LLM_ENABLED": "yes", "LLM_PROVIDER": "anthropic", "LLM_BASE_URL": "http://x", "LLM_FALLBACK_MODELS": "m"}
	normalizeAnswers(a)
	if !filepath.IsAbs(a.Get("GITHUB_APP_PRIVATE_KEY_FILE")) {
		t.Errorf("pem path not absolute: %s", a.Get("GITHUB_APP_PRIVATE_KEY_FILE"))
	}
	if a.Has("LLM_BASE_URL") || a.Has("LLM_FALLBACK_MODELS") {
		t.Error("anthropic should clear base URL and fallback models")
	}
}

func TestVersionHelpers(t *testing.T) {
	if v := parseVersion("go version go1.27.4 linux/amd64"); v != "1.27.4" {
		t.Errorf("parseVersion go = %q", v)
	}
	if v := parseVersion("Terraform v1.9.8\non linux_amd64"); v != "1.9.8" {
		t.Errorf("parseVersion terraform = %q", v)
	}
	for _, tc := range []struct {
		have, need string
		ok         bool
	}{{"2.43.0", "2.20", true}, {"2.19", "2.20", false}, {"1.9", "1.9", true}, {"1.10.1", "1.9", true}, {"3.8.10", "3.9", false}} {
		if versionGE(tc.have, tc.need) != tc.ok {
			t.Errorf("versionGE(%s, %s) != %v", tc.have, tc.need, tc.ok)
		}
	}
}

func TestPlatformAPIs(t *testing.T) {
	apis, err := platformAPIs("../../../..")
	if err != nil {
		t.Skip("locals.tf not found:", err)
	}
	if len(apis) < 5 || apis[0] != "cloudresourcemanager.googleapis.com" {
		t.Errorf("apis = %v", apis)
	}
}

func TestLocalEnvContent(t *testing.T) {
	got := localEnvContent("A=1\nSESSION_KEY=change-me\nWEBHOOK_SECRET=\nB=2\n", "k", "h")
	if got != "A=1\nSESSION_KEY=k\nWEBHOOK_SECRET=h\nB=2\n" {
		t.Errorf("got %q", got)
	}
}
