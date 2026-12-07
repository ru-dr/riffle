package steps

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// QuestionSection is one titled group of questions (Google Cloud, GitHub, AI summary).
type QuestionSection struct {
	Title  string
	Fields []core.Field
}

// ---- validators (ported from setup.sh's v_*) ---------------------------------------------------------------------

func reCheck(pattern, msg string) func(string) error {
	re := regexp.MustCompile(pattern)
	return func(v string) error {
		if !re.MatchString(v) {
			return errors.New(msg)
		}
		return nil
	}
}

// optional wraps a validator so that an empty value passes.
func optional(f func(string) error) func(string) error {
	return func(v string) error {
		if v == "" {
			return nil
		}
		return f(v)
	}
}

func oneOf(msg string, opts ...string) func(string) error {
	return func(v string) error {
		for _, o := range opts {
			if v == o {
				return nil
			}
		}
		return errors.New(msg)
	}
}

var (
	VProject  = reCheck(`^[a-z][a-z0-9-]{4,28}[a-z0-9]$`, "a project id: 6-30 lowercase letters, digits, hyphens")
	VRegion   = reCheck(`^[a-z]+-[a-z]+[0-9]+$`, "a region such as us-central1 or europe-west1")
	VEnv      = oneOf("staging or prod", "staging", "prod")
	VBucket   = reCheck(`^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$`, "a bucket name: 3-63 lowercase letters, digits, . _ -")
	VRepo     = reCheck(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`, "owner/name of your fork on GitHub")
	VBranch   = oneOf("main or dev (the images workflow pushes images only from these)", "main", "dev")
	VHostOpt  = optional(reCheck(`^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$`, "a hostname such as riffle.example.com (no http://), or empty"))
	VEmails   = optional(reCheck(`^[^@, ]+@[^@, ]+(,[^@, ]+@[^@, ]+)*$`, "comma-separated email addresses, or empty"))
	VOwnerOpt = optional(reCheck(`^[A-Za-z0-9-]+$`, "a GitHub organisation login, or empty"))
	VAppName  = reCheck(`^[A-Za-z0-9][A-Za-z0-9 ._-]{0,33}$`, "1-34 characters: letters, digits, space . _ -")
	VAppID    = reCheck(`^[0-9]+$`, "the App ID, a number (App settings > General)")
	VSlug     = reCheck(`^[a-z0-9][a-z0-9-]*$`, "the App's URL name (github.com/apps/<slug>)")
	VClientID = reCheck(`^[A-Za-z0-9._-]{8,}$`, "the Client ID (App settings > General)")
	VSecret   = reCheck(`^[^'\s]+$`, "must not be empty, contain spaces or quotes")
	VModel    = reCheck(`^[^'\s]+$`, "a model name, no spaces")
	VModels   = optional(reCheck(`^[^'\s]+$`, "comma-separated model names, no spaces"))
	VURL      = reCheck(`^https?://[^'\s]+$`, "an http(s) URL")
	VTag      = reCheck(`^sha-[0-9a-f]{12}$`, "an image tag: sha-<12 hex characters>")
	VPort     = reCheck(`^[0-9]{4,5}$`, "a port number")
	VYesNo    = oneOf("yes or no", "yes", "no")
)

// VPEM checks that the file exists and holds a PEM private key.
func VPEM(v string) error {
	b, err := os.ReadFile(v)
	if err != nil {
		return fmt.Errorf("no such file: %s", v)
	}
	if !regexp.MustCompile(`BEGIN .*PRIVATE KEY`).Match(b) {
		return fmt.Errorf("%s is not a PEM private key", v)
	}
	return nil
}

func fixed(v string) func(core.Answers) string { return func(core.Answers) string { return v } }

func is(key, val string) func(core.Answers) bool {
	return func(a core.Answers) bool { return a.Get(key) == val }
}

func and(fs ...func(core.Answers) bool) func(core.Answers) bool {
	return func(a core.Answers) bool {
		for _, f := range fs {
			if !f(a) {
				return false
			}
		}
		return true
	}
}

// readQuick runs a read-only command with a short timeout for a default value; "" on any error.
func readQuick(name string, args ...string) string {
	if !core.Have(name) {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out2line(string(out)))
}

func out2line(s string) string {
	s, _, _ = strings.Cut(strings.TrimSpace(s), "\n")
	return s
}

var originRe = regexp.MustCompile(`^(https://([^@/]+@)?|ssh://git@|git@)github\.com[:/]`)

// OriginRepo turns a git remote URL into owner/name, as setup.sh's origin_repo does.
func OriginRepo(url string) string {
	s := originRe.ReplaceAllString(strings.TrimSpace(url), "")
	s = strings.TrimSuffix(s, ".git")
	return strings.TrimSuffix(s, "/")
}

// defaultAppName is riffle-<first 19 characters of the project>-<environment>.
func defaultAppName(a core.Answers) string {
	p := a.Get("GCP_PROJECT")
	if len(p) > 19 {
		p = p[:19]
	}
	return "riffle-" + p + "-" + a.Get("ENVIRONMENT")
}

const manualAppHelp = `Create the App at https://github.com/settings/apps/new (or your organisation's Settings > Developer settings)

Homepage URL        <base>/app
Callback URL        <base>/app/auth/callback      (keep 'Expire user authorization tokens' on)
Setup URL           <base>/app/setup              ('Redirect on update' on)
Webhook             active; URL and secret are set by this tool (enter any URL for now)
Repository perms    Checks: read and write; Pull requests, Contents, Commit statuses, Metadata: read
Organisation perms  Members: read
Events              Pull request, Push, Check suite (installation events are always sent)
Where installable   Only on this account

<base> is http://<PUBLIC_HOST, or the load balancer IP shown after the platform step>.
Then generate a private key (.pem) and a client secret on the App's page.`

// CloudQuestions are every answer `cloud` needs, in setup.sh's order (questions_cloud), grouped by section.
func CloudQuestions() []QuestionSection {
	manifest := is("GITHUB_APP_MODE", "manifest")
	manual := is("GITHUB_APP_MODE", "manual")
	llm := is("LLM_ENABLED", "yes")
	openai := and(llm, is("LLM_PROVIDER", "openai_compatible"))
	return []QuestionSection{
		{Title: "Google Cloud", Fields: []core.Field{
			{Key: "GCP_PROJECT", Title: "GCP project id (must exist, with billing)", Kind: core.Text, Validate: VProject,
				Default: func(core.Answers) string { return readQuick("gcloud", "config", "get-value", "project") }},
			{Key: "GCP_REGION", Title: "Region", Kind: core.Text, Default: fixed("us-central1"), Validate: VRegion},
			{Key: "ENVIRONMENT", Title: "Environment (resources are named riffle-<environment>-*)", Kind: core.Choice,
				Options: []string{"prod", "staging"}, Default: fixed("prod"), Validate: VEnv},
			{Key: "STATE_BUCKET", Title: "Terraform state bucket (created if missing)", Kind: core.Text, Validate: VBucket,
				Default: func(a core.Answers) string {
					p := a.Get("GCP_PROJECT")
					if p == "" {
						p = "project"
					}
					return p + "-riffle-tfstate"
				}},
			{Key: "PROTECT", Title: "Protect the database, Redis, buckets and cluster from deletion?", Kind: core.YesNo,
				Options: []string{"yes", "no"}, Validate: VYesNo,
				Default: func(a core.Answers) string {
					if a.Get("ENVIRONMENT") == "prod" {
						return "yes"
					}
					return "no"
				}},
			{Key: "HIGH_AVAILABILITY", Title: "High availability: Cloud SQL standby and Redis replica in a second zone (roughly doubles their cost)?",
				Kind: core.YesNo, Options: []string{"yes", "no"}, Default: fixed("no"), Validate: VYesNo},
			{Key: "ALERT_EMAILS", Title: "Alert email addresses, comma-separated (optional)", Kind: core.Text, Validate: VEmails, Optional: true},
		}},
		{Title: "GitHub", Fields: []core.Field{
			{Key: "GITHUB_REPO", Title: "Your fork, owner/name (Argo CD deploys from it)", Kind: core.Text, Validate: VRepo,
				Default: func(core.Answers) string { return OriginRepo(readQuick("git", "remote", "get-url", "origin")) }},
			{Key: "ARGO_REVISION", Title: "Branch Argo CD follows and the images are built from (main or dev)", Kind: core.Choice,
				Options: []string{"main", "dev"}, Default: fixed("main"), Validate: VBranch},
			{Key: "PUBLIC_HOST", Title: "Public hostname pointed at Riffle (optional; empty uses the load balancer IP)", Kind: core.Text,
				Validate: VHostOpt, Optional: true},
			{Key: "GITHUB_APP_MODE", Title: "GitHub App: create it from a manifest in your browser, or enter an existing App", Kind: core.Choice,
				Options: []string{"manifest", "manual"}, Default: fixed("manifest"), Validate: oneOf("one of manifest manual", "manifest", "manual")},
			{Key: "GITHUB_APP_OWNER", Title: "Organisation that owns the App (empty: your personal account)", Kind: core.Text,
				Validate: VOwnerOpt, Optional: true, When: manifest},
			{Key: "GITHUB_APP_NAME", Title: "App name (unique on GitHub)", Kind: core.Text, Default: defaultAppName, Validate: VAppName, When: manifest},
			{Key: "MANIFEST_PORT", Title: "Local port for the browser callback", Kind: core.Text, Default: fixed("8765"), Validate: VPort, When: manifest},
			{Key: "GITHUB_APP_ID", Title: "App ID", Help: manualAppHelp, Kind: core.Text, Validate: VAppID, When: manual},
			{Key: "GITHUB_APP_SLUG", Title: "App slug (github.com/apps/<slug>)", Kind: core.Text, Validate: VSlug, When: manual},
			{Key: "GITHUB_CLIENT_ID", Title: "Client ID", Kind: core.Text, Validate: VClientID, When: manual},
			{Key: "GITHUB_CLIENT_SECRET", Title: "Client secret", Kind: core.Secret, Validate: VSecret, When: manual},
			{Key: "GITHUB_APP_PRIVATE_KEY_FILE", Title: "Path to the App's private key (.pem)", Kind: core.Text, Validate: VPEM, When: manual},
		}},
		{Title: "AI summary (optional)", Fields: []core.Field{
			{Key: "LLM_ENABLED", Title: "Turn on the LLM explainer? It sends PR diffs to the provider you choose", Kind: core.YesNo,
				Options: []string{"yes", "no"}, Default: fixed("no"), Validate: VYesNo},
			{Key: "LLM_PROVIDER", Title: "Provider", Kind: core.Choice, Options: []string{"anthropic", "openai_compatible"},
				Default: fixed("anthropic"), Validate: oneOf("one of anthropic openai_compatible", "anthropic", "openai_compatible"), When: llm},
			{Key: "LLM_BASE_URL", Title: "Base URL of the OpenAI-compatible API", Kind: core.Text, Validate: VURL, When: openai},
			{Key: "LLM_MODEL", Title: "Model", Kind: core.Text, Validate: VModel, When: llm,
				Default: func(a core.Answers) string {
					if a.Get("LLM_PROVIDER") == "openai_compatible" {
						return ""
					}
					return "claude-sonnet-5-5"
				}},
			{Key: "LLM_FALLBACK_MODELS", Title: "Fallback models, comma-separated (optional)", Kind: core.Text, Validate: VModels,
				Optional: true, When: openai},
			{Key: "LLM_API_KEY", Title: "API key", Kind: core.Secret, Validate: VSecret, When: llm},
		}},
		{Title: "First model (optional)", Fields: []core.Field{
			{Key: "DATASET_FILE", Title: "Data release to train the first global model from (dataset_merged.parquet or the miner's release .zip; empty: no model yet)",
				Help: "Until a model is registered every PR is shown unranked. With a file, setup uploads it as the data release, " +
					"trains and promotes the global model (about an hour on Spot capacity) and turns on the weekly retraining. " +
					"It is the repo miner's dataset table (build_dataset.py --out, or merge_shards.py's *_merged.parquet), " +
					"mined with a GITHUB_TOKEN so it has the outcome labels; the snapshot and commit-feature files are not needed.",
				Kind: core.Text, Validate: optional(VDataset), Optional: true},
		}},
		// setup.sh never asks IMAGE_TAG up front (the images step does, when the run is pinned); it is only checked
		// here when an answers file already sets it.
		{Title: "Images", Fields: []core.Field{
			{Key: "IMAGE_TAG", Title: "Image tag (already built; skips the images workflow)", Kind: core.Text, Validate: optional(VTag),
				Optional: true, When: func(a core.Answers) bool { return a.Has("IMAGE_TAG") }},
		}},
	}
}

// LocalQuestions: `local` asks nothing (setup.sh's mode_local has no questions; .env is generated).
func LocalQuestions() []QuestionSection { return nil }

// CheckAnswers is setup.sh's non-interactive (--answers) pass: for every field whose When holds, a valid saved
// value is kept, a missing value takes its default when the default is valid, and everything else is reported
// as "KEY: reason". It fills defaults into a.
func CheckAnswers(a core.Answers, secs []QuestionSection) []string {
	var bad []string
	for _, s := range secs {
		for _, f := range s.Fields {
			if f.When != nil && !f.When(a) {
				continue
			}
			check := func(v string) error {
				if f.Validate != nil {
					return f.Validate(v)
				}
				if v == "" && !f.Optional {
					return errors.New("required")
				}
				return nil
			}
			if cur := a.Get(f.Key); cur != "" {
				if err := check(cur); err != nil {
					bad = append(bad, f.Key+": "+err.Error())
				}
				continue
			}
			def := ""
			if f.Default != nil {
				def = f.Default(a)
			}
			if err := check(def); err != nil {
				bad = append(bad, f.Key+": missing ("+err.Error()+")")
				continue
			}
			if def != "" {
				a.Set(f.Key, def)
			}
		}
	}
	return bad
}

// normalizeAnswers applies what setup.sh does right after asking: an absolute private key path, and no base URL or
// fallback models for the anthropic provider.
func normalizeAnswers(a core.Answers) {
	if p := a.Get("GITHUB_APP_PRIVATE_KEY_FILE"); p != "" && a.Get("GITHUB_APP_MODE") == "manual" {
		if _, err := os.Stat(p); err == nil {
			if abs, err := filepath.Abs(p); err == nil {
				a.Set("GITHUB_APP_PRIVATE_KEY_FILE", abs)
			}
		}
	}
	if p := a.Get("DATASET_FILE"); p != "" {
		if abs, err := filepath.Abs(p); err == nil {
			a.Set("DATASET_FILE", abs)
		}
	}
	if a.Get("LLM_ENABLED") == "yes" && a.Get("LLM_PROVIDER") != "openai_compatible" {
		a.Set("LLM_BASE_URL", "")
		a.Set("LLM_FALLBACK_MODELS", "")
	}
}
