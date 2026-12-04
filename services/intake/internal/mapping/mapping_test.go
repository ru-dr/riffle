package mapping

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

// The repo root, from services/intake/internal/mapping.
var root = filepath.Join("..", "..", "..", "..")

var now = time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC)

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(root, "fixtures", "webhooks", name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// contract compiles contracts/<name>.schema.json with format checks on, so a message that
// drifts from the contract fails here, not in the scorer.
func contract(t *testing.T, name string) *jsonschema.Schema {
	t.Helper()
	path := filepath.Join(root, "contracts", name+".schema.json")
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	doc, err := jsonschema.UnmarshalJSON(f)
	if err != nil {
		t.Fatal(err)
	}
	c := jsonschema.NewCompiler()
	c.AssertFormat()
	if err := c.AddResource(path, doc); err != nil {
		t.Fatal(err)
	}
	s, err := c.Compile(path)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func validate(t *testing.T, m Message) map[string]any {
	t.Helper()
	name := strings.SplitN(m.Schema, "/", 2)[0]
	inst, err := jsonschema.UnmarshalJSON(bytes.NewReader(m.Data))
	if err != nil {
		t.Fatal(err)
	}
	if err := contract(t, name).Validate(inst); err != nil {
		t.Fatalf("%s breaks contracts/%s.schema.json:\n%v", m.Data, name, err)
	}
	var out map[string]any
	_ = json.Unmarshal(m.Data, &out)
	return out
}

func TestPullRequestOpenedBecomesOnePrEvent(t *testing.T) {
	r, err := Map("pull_request", "d-1", fixture(t, "pull_request.opened.json"), now)
	if err != nil || r.Ignored != "" || len(r.Messages) != 1 {
		t.Fatalf("got %+v, %v", r, err)
	}
	m := r.Messages[0]
	if m.Topic != TopicPrEvents || m.OrderingKey != "48213/acme-corp/payments#42" || m.Schema != "pr_event/1.0" {
		t.Fatalf("routing: %+v", m)
	}
	got := validate(t, m)
	want := map[string]any{"delivery_id": "d-1", "tenant_id": "48213", "repo": "acme-corp/payments", "pr_number": 42.0,
		"action": "opened", "head_sha": "a3f1c9e2" + strings.Repeat("0", 32), "received_at": "2026-11-26T10:00:00Z"}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %v, want %v", k, got[k], v)
		}
	}
}

func TestSynchronizeCarriesTheNewHead(t *testing.T) {
	r, err := Map("pull_request", "d-2", fixture(t, "pull_request.synchronize.json"), now)
	if err != nil || len(r.Messages) != 1 {
		t.Fatalf("got %+v, %v", r, err)
	}
	if got := validate(t, r.Messages[0]); got["head_sha"] != "b7d2e4f1"+strings.Repeat("0", 32) || got["action"] != "synchronize" {
		t.Fatalf("got %v", got)
	}
}

func TestACheckSuiteWithTwoPRsFansOutWithSuffixedDeliveryIDs(t *testing.T) {
	r, err := Map("check_suite", "d-3", fixture(t, "check_suite.completed.json"), now)
	if err != nil || len(r.Messages) != 2 {
		t.Fatalf("got %+v, %v", r, err)
	}
	for i, pr := range []string{"42", "57"} {
		got := validate(t, r.Messages[i])
		if got["delivery_id"] != "d-3:"+pr || got["action"] != "ci_completed" {
			t.Errorf("message %d: %v", i, got)
		}
		if r.Messages[i].OrderingKey != "48213/acme-corp/payments#"+pr {
			t.Errorf("message %d ordering key %q", i, r.Messages[i].OrderingKey)
		}
	}
}

func TestACheckSuiteWithOnePRKeepsTheDeliveryIDAsIs(t *testing.T) {
	var p map[string]any
	_ = json.Unmarshal(fixture(t, "check_suite.completed.json"), &p)
	suite := p["check_suite"].(map[string]any)
	suite["pull_requests"] = suite["pull_requests"].([]any)[:1]
	body, _ := json.Marshal(p)
	r, err := Map("check_suite", "d-4", body, now)
	if err != nil || len(r.Messages) != 1 || validate(t, r.Messages[0])["delivery_id"] != "d-4" {
		t.Fatalf("got %+v, %v", r, err)
	}
}

func TestIgnored(t *testing.T) {
	cases := []struct{ event, file, reason string }{
		{"check_suite", "check_suite.completed.fork.json", "no_pull_requests"},
		{"ping", "ping.json", "no_installation"},
		{"issues", "pull_request.opened.json", "event_not_handled"},
	}
	for _, c := range cases {
		r, err := Map(c.event, "d", fixture(t, c.file), now)
		if err != nil || r.Ignored != c.reason || len(r.Messages) != 0 {
			t.Errorf("%s %s: got %+v, %v; want ignored %q", c.event, c.file, r, err, c.reason)
		}
	}
}

// edit decodes a fixture, lets f change it and encodes it again.
func edit(t *testing.T, name string, f func(map[string]any)) []byte {
	t.Helper()
	var p map[string]any
	if err := json.Unmarshal(fixture(t, name), &p); err != nil {
		t.Fatal(err)
	}
	f(p)
	b, _ := json.Marshal(p)
	return b
}

func TestAMergedPRBecomesOneOutcomeEvent(t *testing.T) {
	r, err := Map("pull_request", "d-10", fixture(t, "pull_request.closed.json"), now)
	if err != nil || r.Ignored != "" || len(r.Messages) != 1 {
		t.Fatalf("got %+v, %v", r, err)
	}
	m := r.Messages[0]
	if m.Topic != TopicOutcomeEvents || m.OrderingKey != "48213/acme-corp/payments" || m.Schema != "outcome_event/1.0" {
		t.Fatalf("routing: %+v", m)
	}
	got := validate(t, m)
	want := map[string]any{"kind": "pr_closed", "pr_number": 42.0, "merged": true,
		"merge_commit_sha": "c0ffee" + strings.Repeat("0", 31) + "042", "merged_at": "2026-11-25T16:40:00Z",
		"closed_at": "2026-11-25T16:40:00Z", "base_ref": "main", "default_branch": "main"}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %v, want %v", k, got[k], v)
		}
	}
}

func TestAnUnmergedCloseHasNoMergeCommit(t *testing.T) {
	body := edit(t, "pull_request.closed.json", func(p map[string]any) {
		pr := p["pull_request"].(map[string]any)
		pr["merged"] = false
		pr["merged_at"] = nil // GitHub still fills merge_commit_sha (the test merge); it must not pass through
	})
	r, err := Map("pull_request", "d-11", body, now)
	if err != nil || len(r.Messages) != 1 {
		t.Fatalf("got %+v, %v", r, err)
	}
	got := validate(t, r.Messages[0])
	if got["merged"] != false || got["merge_commit_sha"] != nil || got["merged_at"] != nil {
		t.Fatalf("got %v", got)
	}
	if _, ok := got["merge_commit_sha"]; !ok {
		t.Fatal("merge_commit_sha must be present as null")
	}
}

func TestAReopenGoesToBothTopics(t *testing.T) {
	body := edit(t, "pull_request.closed.json", func(p map[string]any) { p["action"] = "reopened" })
	r, err := Map("pull_request", "d-12", body, now)
	if err != nil || len(r.Messages) != 2 {
		t.Fatalf("got %+v, %v", r, err)
	}
	if r.Messages[0].Topic != TopicPrEvents || r.Messages[1].Topic != TopicOutcomeEvents {
		t.Fatalf("topics %s, %s", r.Messages[0].Topic, r.Messages[1].Topic)
	}
	got := validate(t, r.Messages[1])
	if got["kind"] != "pr_reopened" || got["merged"] != nil {
		t.Fatalf("got %v", got)
	}
	validate(t, r.Messages[0])
}

func TestAPushToTheDefaultBranchListsItsCommits(t *testing.T) {
	r, err := Map("push", "d-13", fixture(t, "push.json"), now)
	if err != nil || len(r.Messages) != 1 {
		t.Fatalf("got %+v, %v", r, err)
	}
	got := validate(t, r.Messages[0])
	shas := got["commit_shas"].([]any)
	// the revert was first pushed to its own branch (distinct false): it is listed all the same
	if got["kind"] != "push" || len(shas) != 2 || shas[0] != "d00d"+strings.Repeat("0", 33)+"050" {
		t.Fatalf("got %v", got)
	}
	if _, leaked := got["message"]; leaked || strings.Contains(string(r.Messages[0].Data), "Revert") {
		t.Fatal("commit messages must not be published")
	}
}

func TestACheckSuiteOnTheDefaultBranchIsAnOutcome(t *testing.T) {
	r, err := Map("check_suite", "d-14", fixture(t, "check_suite.completed.main.json"), now)
	if err != nil || r.Ignored != "" || len(r.Messages) != 1 {
		t.Fatalf("got %+v, %v", r, err)
	}
	got := validate(t, r.Messages[0])
	if got["kind"] != "check_suite" || got["conclusion"] != "failure" || got["default_branch"] != "main" {
		t.Fatalf("got %v", got)
	}
	// a PR branch's suite is not: only the PrEvents
	r, err = Map("check_suite", "d-15", fixture(t, "check_suite.completed.json"), now)
	if err != nil || len(r.Messages) != 2 || r.Messages[0].Topic != TopicPrEvents || r.Messages[1].Topic != TopicPrEvents {
		t.Fatalf("got %+v, %v", r, err)
	}
}

func TestPushesThatSettleNothingAreIgnored(t *testing.T) {
	for name, c := range map[string]struct {
		f      func(map[string]any)
		reason string
	}{
		"other branch":   {func(p map[string]any) { p["ref"] = "refs/heads/feature" }, "not_default_branch"},
		"tag":            {func(p map[string]any) { p["ref"] = "refs/tags/main" }, "not_default_branch"},
		"branch deleted": {func(p map[string]any) { p["deleted"] = true; p["commits"] = []any{} }, "no_commits"},
	} {
		r, err := Map("push", "d", edit(t, "push.json", c.f), now)
		if err != nil || r.Ignored != c.reason || len(r.Messages) != 0 {
			t.Errorf("%s: got %+v, %v; want ignored %q", name, r, err, c.reason)
		}
	}
}

func TestInstallationCreatedListsItsRepositories(t *testing.T) {
	r, err := Map("installation", "d-5", fixture(t, "installation.created.json"), now)
	if err != nil || len(r.Messages) != 1 {
		t.Fatalf("got %+v, %v", r, err)
	}
	m := r.Messages[0]
	if m.Topic != TopicInstallationEvents || m.OrderingKey != "48213" || m.Schema != "installation_event/1.0" {
		t.Fatalf("routing: %+v", m)
	}
	got := validate(t, m)
	if got["action"] != "created" || got["account_login"] != "acme-corp" || len(got["repositories_added"].([]any)) != 2 ||
		len(got["repositories_removed"].([]any)) != 0 {
		t.Fatalf("got %v", got)
	}
}

func TestInstallationDeletedAndRepositoriesRemoved(t *testing.T) {
	for _, c := range []struct{ event, file, action string }{
		{"installation", "installation.deleted.json", "deleted"},
		{"installation_repositories", "installation_repositories.removed.json", "removed"},
	} {
		r, err := Map(c.event, "d-6", fixture(t, c.file), now)
		if err != nil || len(r.Messages) != 1 {
			t.Fatalf("%s: got %+v, %v", c.file, r, err)
		}
		if got := validate(t, r.Messages[0]); got["action"] != c.action {
			t.Errorf("%s: got %v", c.file, got)
		}
	}
}

func TestMalformedPayloadsAreRejectedNotPublished(t *testing.T) {
	for name, body := range map[string]string{
		"not json":     `{`,
		"bad head sha": `{"action":"opened","installation":{"id":1},"repository":{"full_name":"a/b"},"pull_request":{"number":1,"head":{"sha":"xyz"}}}`,
		"no pr number": `{"action":"opened","installation":{"id":1},"repository":{"full_name":"a/b"},"pull_request":{"head":{"sha":"` + strings.Repeat("a", 40) + `"}}}`,
		"no account":   `{"action":"created","installation":{"id":1}}`,
	} {
		event := "pull_request"
		if name == "no account" {
			event = "installation"
		}
		if _, err := Map(event, "d", []byte(body), now); !errors.Is(err, ErrMalformed) {
			t.Errorf("%s: want ErrMalformed, got %v", name, err)
		}
	}
}
