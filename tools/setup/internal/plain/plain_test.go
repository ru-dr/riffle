package plain

import (
	"bytes"
	"errors"
	"strings"
	"testing"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

func fields() []core.Field {
	return []core.Field{
		{Key: "GCP_PROJECT", Title: "Project", Help: "a project id", Validate: func(v string) error {
			if strings.ContainsAny(v, "_ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
				return errors.New("lowercase letters, digits, hyphens")
			}
			return nil
		}},
		{Key: "GCP_REGION", Title: "Region", Default: func(core.Answers) string { return "us-central1" }},
		{Key: "ENVIRONMENT", Title: "Env", Kind: core.Choice, Options: []string{"prod", "staging"}},
		{Key: "ALERT_EMAILS", Title: "Alerts", Optional: true},
		{Key: "LLM_API_KEY", Title: "Key", Kind: core.Secret, When: func(a core.Answers) bool { return a.Yes("LLM_ENABLED") }},
	}
}

func TestNonInteractive(t *testing.T) {
	a := core.Answers{"GCP_PROJECT": "Bad_Project", "ENVIRONMENT": "qa"}
	u := &UI{A: a, NonInteractive: true, Out: &bytes.Buffer{}, Err: &bytes.Buffer{}}
	if err := u.Ask("Google Cloud", fields()); err != nil {
		t.Fatal(err)
	}
	got := strings.Join(u.Missing(), "\n")
	for _, want := range []string{"GCP_PROJECT: lowercase", "ENVIRONMENT: one of prod, staging"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in\n%s", want, got)
		}
	}
	if a["GCP_REGION"] != "us-central1" {
		t.Errorf("default not applied: %q", a["GCP_REGION"])
	}
	if strings.Contains(got, "LLM_API_KEY") || strings.Contains(got, "ALERT_EMAILS") {
		t.Errorf("hidden or optional fields reported: %s", got)
	}
}

func TestInteractive(t *testing.T) {
	a := core.Answers{}
	var out bytes.Buffer
	u := &UI{A: a, TTY: true, Out: &out, Err: &out, In: strings.NewReader("Bad_One\nmy-proj-123\n\n2\n\n")}
	if err := u.Ask("Google Cloud", fields()); err != nil {
		t.Fatal(err)
	}
	if a["GCP_PROJECT"] != "my-proj-123" || a["GCP_REGION"] != "us-central1" || a["ENVIRONMENT"] != "staging" {
		t.Errorf("answers %v", a)
	}
}

func TestConfirm(t *testing.T) {
	var out bytes.Buffer
	u := &UI{Out: &out, Err: &out}
	if _, err := u.Confirm("Apply?"); err == nil {
		t.Error("no terminal and no --yes must fail")
	}
	u.Yes = true
	if ok, _ := u.Confirm("Apply?"); !ok {
		t.Error("--yes must confirm")
	}
	u.Yes, u.DryRun = false, true
	if ok, _ := u.Confirm("Apply?"); !ok || !strings.Contains(out.String(), "(dry run) would ask: Apply?") {
		t.Error("dry run must confirm and say so")
	}
}
