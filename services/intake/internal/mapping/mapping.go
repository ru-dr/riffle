// Package mapping turns a verified GitHub delivery into the messages intake publishes:
// PrEvent on pr-events (contracts/pr_event.schema.json), InstallationEvent on
// installation-events (contracts/installation_event.schema.json) and OutcomeEvent on
// outcome-events (contracts/outcome_event.schema.json). It reads only identifiers and times
// from the payload and never calls GitHub: intake's job ends at publish.
package mapping

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"time"
)

// Topics by their name in infra/pubsub/topics.json. The publisher maps them to the names in
// GCP (riffle-<environment>-<name>).
const (
	TopicPrEvents           = "pr-events"
	TopicInstallationEvents = "installation-events"
	TopicOutcomeEvents      = "outcome-events"
)

// Message is one thing to publish.
type Message struct {
	Topic       string
	OrderingKey string
	DeliveryID  string // the message's own delivery id (suffixed when one delivery fans out)
	TenantID    string
	Schema      string // contract name and version, sent as a message attribute
	Data        []byte
}

// Result is what a delivery maps to. Ignored is set, and Messages empty, when the delivery
// is valid but nothing downstream needs it (a closed PR, a check suite with no PR, ...).
type Result struct {
	Event    string
	Action   string
	TenantID string
	Messages []Message
	Ignored  string
}

// ErrMalformed means the payload lacks something every event of its kind has. GitHub does
// not send these, so the caller answers 400 and logs it.
var ErrMalformed = errors.New("malformed payload")

// PrEvent is contracts/pr_event.schema.json. Field order follows the schema.
type PrEvent struct {
	DeliveryID string `json:"delivery_id"`
	TenantID   string `json:"tenant_id"`
	Repo       string `json:"repo"`
	PRNumber   int    `json:"pr_number"`
	Action     string `json:"action"`
	HeadSHA    string `json:"head_sha"`
	ReceivedAt string `json:"received_at"`
}

// InstallationEvent is contracts/installation_event.schema.json.
type InstallationEvent struct {
	DeliveryID          string       `json:"delivery_id"`
	TenantID            string       `json:"tenant_id"`
	Event               string       `json:"event"`
	Action              string       `json:"action"`
	AccountLogin        string       `json:"account_login"`
	AccountType         string       `json:"account_type"`
	RepositoriesAdded   []Repository `json:"repositories_added"`
	RepositoriesRemoved []Repository `json:"repositories_removed"`
	ReceivedAt          string       `json:"received_at"`
}

// Repository is one entry of an installation event.
type Repository struct {
	ID       int64  `json:"id"`
	FullName string `json:"full_name"`
}

// OutcomeEvent is contracts/outcome_event.schema.json. Which keys are set depends on Kind;
// the others are left out (omitempty), except the pr_closed keys that may be null.
type OutcomeEvent struct {
	DeliveryID    string    `json:"delivery_id"`
	TenantID      string    `json:"tenant_id"`
	Repo          string    `json:"repo"`
	Kind          string    `json:"kind"`
	PRNumber      int       `json:"pr_number,omitempty"`
	HeadSHA       string    `json:"head_sha,omitempty"`
	Closed        *prClosed `json:"-"`
	BaseRef       string    `json:"base_ref,omitempty"`
	DefaultBranch string    `json:"default_branch,omitempty"`
	Before        string    `json:"before,omitempty"`
	After         string    `json:"after,omitempty"`
	CommitSHAs    []string  `json:"commit_shas,omitempty"`
	Conclusion    *string   `json:"-"`
	ReceivedAt    string    `json:"received_at"`
}

// prClosed holds the pr_closed keys, which the contract requires even when null.
type prClosed struct {
	Merged         bool    `json:"merged"`
	MergeCommitSHA *string `json:"merge_commit_sha"`
	ClosedAt       *string `json:"closed_at"`
	MergedAt       *string `json:"merged_at"`
}

// MarshalJSON writes the always-present keys of pr_closed and check_suite, which may be null,
// next to the omitempty ones.
func (e OutcomeEvent) MarshalJSON() ([]byte, error) {
	type plain OutcomeEvent
	base, err := json.Marshal(plain(e))
	if err != nil {
		return nil, err
	}
	extra := map[string]any{}
	if e.Closed != nil {
		extra["merged"] = e.Closed.Merged
		extra["merge_commit_sha"] = e.Closed.MergeCommitSHA
		extra["closed_at"] = e.Closed.ClosedAt
		extra["merged_at"] = e.Closed.MergedAt
	}
	if e.Kind == "check_suite" {
		extra["conclusion"] = e.Conclusion
	}
	if e.Kind == "push" && e.CommitSHAs == nil {
		extra["commit_shas"] = []string{}
	}
	if len(extra) == 0 {
		return base, nil
	}
	var m map[string]any
	if err := json.Unmarshal(base, &m); err != nil {
		return nil, err
	}
	for k, v := range extra {
		m[k] = v
	}
	return json.Marshal(m)
}

// The pull_request actions that can change a PR's risk; every rescore.on trigger.
var prActions = map[string]bool{
	"opened": true, "synchronize": true, "reopened": true,
	"ready_for_review": true, "edited": true, "labeled": true,
}

var installationActions = map[string]bool{
	"created": true, "deleted": true, "suspend": true, "unsuspend": true, "new_permissions_accepted": true,
}

var (
	repoName = regexp.MustCompile(`^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$`)
	sha1Hex  = regexp.MustCompile(`^[0-9a-f]{40}$`)
	// DeliveryID is the shape of GitHub's X-GitHub-Delivery header (a GUID).
	DeliveryID = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)
)

// The parts of GitHub's payloads intake reads. Everything else is ignored.
type payload struct {
	Action       string `json:"action"`
	Installation *struct {
		ID      int64 `json:"id"`
		Account struct {
			Login string `json:"login"`
			Type  string `json:"type"`
		} `json:"account"`
	} `json:"installation"`
	Repository struct {
		FullName      string `json:"full_name"`
		DefaultBranch string `json:"default_branch"`
	} `json:"repository"`
	PullRequest struct {
		Number int `json:"number"`
		Head   struct {
			SHA string `json:"sha"`
		} `json:"head"`
		Base struct {
			Ref string `json:"ref"`
		} `json:"base"`
		Merged         bool    `json:"merged"`
		MergeCommitSHA *string `json:"merge_commit_sha"`
		ClosedAt       *string `json:"closed_at"`
		MergedAt       *string `json:"merged_at"`
	} `json:"pull_request"`
	CheckSuite struct {
		HeadSHA      string  `json:"head_sha"`
		HeadBranch   *string `json:"head_branch"`
		Conclusion   *string `json:"conclusion"`
		PullRequests []struct {
			Number int `json:"number"`
		} `json:"pull_requests"`
	} `json:"check_suite"`
	// push
	Ref     string `json:"ref"`
	Before  string `json:"before"`
	After   string `json:"after"`
	Deleted bool   `json:"deleted"`
	Commits []struct {
		ID string `json:"id"`
	} `json:"commits"`
	Repositories        []Repository `json:"repositories"`
	RepositoriesAdded   []Repository `json:"repositories_added"`
	RepositoriesRemoved []Repository `json:"repositories_removed"`
}

// Map maps one delivery. event is the X-GitHub-Event header, delivery the X-GitHub-Delivery
// header (already checked against DeliveryID), now the time it was verified.
func Map(event, delivery string, body []byte, now time.Time) (Result, error) {
	var p payload
	if err := json.Unmarshal(body, &p); err != nil {
		return Result{}, fmt.Errorf("%w: %v", ErrMalformed, err)
	}
	r := Result{Event: event, Action: p.Action}
	if p.Installation == nil || p.Installation.ID <= 0 {
		r.Ignored = "no_installation"
		return r, nil
	}
	r.TenantID = strconv.FormatInt(p.Installation.ID, 10)
	received := now.UTC().Format(time.RFC3339Nano)

	switch event {
	case "pull_request":
		if prActions[p.Action] {
			m, err := prMessage(PrEvent{DeliveryID: delivery, TenantID: r.TenantID, Repo: p.Repository.FullName,
				PRNumber: p.PullRequest.Number, Action: p.Action, HeadSHA: p.PullRequest.Head.SHA, ReceivedAt: received})
			if err != nil {
				return Result{}, err
			}
			r.Messages = []Message{m}
		}
		// A close settles the PR's outcome; a reopen undoes it. Both go to the labeler.
		if p.Action == "closed" || p.Action == "reopened" {
			ev := OutcomeEvent{DeliveryID: delivery, TenantID: r.TenantID, Repo: p.Repository.FullName,
				Kind: "pr_" + p.Action, PRNumber: p.PullRequest.Number, HeadSHA: p.PullRequest.Head.SHA,
				BaseRef: p.PullRequest.Base.Ref, DefaultBranch: p.Repository.DefaultBranch, ReceivedAt: received}
			if p.Action == "closed" {
				c, err := closedKeys(p)
				if err != nil {
					return Result{}, err
				}
				ev.Closed = c
			}
			m, err := outcomeMessage(ev)
			if err != nil {
				return Result{}, err
			}
			r.Messages = append(r.Messages, m)
		}
		if len(r.Messages) == 0 {
			r.Ignored = "action_not_scored"
		}

	case "push":
		// Only the default branch: a revert or hotfix that never reached it did not land
		// (the repo miner searches the same history). A deleted branch brings no commits.
		if p.Repository.DefaultBranch == "" || p.Ref != "refs/heads/"+p.Repository.DefaultBranch {
			r.Ignored = "not_default_branch"
			return r, nil
		}
		if p.Deleted || len(p.Commits) == 0 {
			r.Ignored = "no_commits"
			return r, nil
		}
		shas := make([]string, 0, len(p.Commits))
		for _, c := range p.Commits {
			shas = append(shas, c.ID)
		}
		m, err := outcomeMessage(OutcomeEvent{DeliveryID: delivery, TenantID: r.TenantID, Repo: p.Repository.FullName,
			Kind: "push", DefaultBranch: p.Repository.DefaultBranch, Before: p.Before, After: p.After,
			CommitSHAs: shas, ReceivedAt: received})
		if err != nil {
			return Result{}, err
		}
		r.Messages = []Message{m}

	case "check_suite":
		if p.Action != "completed" {
			r.Ignored = "action_not_scored"
			return r, nil
		}
		// A suite on the default branch is the CI of what landed there, for the labeler
		// (label_ci_fail is the merge commit's CI).
		if br := p.CheckSuite.HeadBranch; br != nil && *br != "" && *br == p.Repository.DefaultBranch {
			m, err := outcomeMessage(OutcomeEvent{DeliveryID: delivery, TenantID: r.TenantID, Repo: p.Repository.FullName,
				Kind: "check_suite", HeadSHA: p.CheckSuite.HeadSHA, DefaultBranch: *br,
				Conclusion: p.CheckSuite.Conclusion, ReceivedAt: received})
			if err != nil {
				return Result{}, err
			}
			r.Messages = append(r.Messages, m)
		}
		// A fork's PRs are not listed in its check suite, and finding them would need a
		// GitHub call, which intake never makes. Those PRs are rescored on their next push.
		if len(p.CheckSuite.PullRequests) == 0 {
			if len(r.Messages) == 0 {
				r.Ignored = "no_pull_requests"
			}
			return r, nil
		}
		fanOut := len(p.CheckSuite.PullRequests) > 1
		for _, pr := range p.CheckSuite.PullRequests {
			id := delivery
			if fanOut {
				id = delivery + ":" + strconv.Itoa(pr.Number)
			}
			m, err := prMessage(PrEvent{DeliveryID: id, TenantID: r.TenantID, Repo: p.Repository.FullName,
				PRNumber: pr.Number, Action: "ci_completed", HeadSHA: p.CheckSuite.HeadSHA, ReceivedAt: received})
			if err != nil {
				return Result{}, err
			}
			r.Messages = append(r.Messages, m)
		}

	case "installation", "installation_repositories":
		if event == "installation" && !installationActions[p.Action] ||
			event == "installation_repositories" && p.Action != "added" && p.Action != "removed" {
			r.Ignored = "action_not_handled"
			return r, nil
		}
		ev := InstallationEvent{DeliveryID: delivery, TenantID: r.TenantID, Event: event, Action: p.Action,
			AccountLogin: p.Installation.Account.Login, AccountType: p.Installation.Account.Type,
			RepositoriesAdded: nonNil(p.RepositoriesAdded), RepositoriesRemoved: nonNil(p.RepositoriesRemoved), ReceivedAt: received}
		if event == "installation" && p.Action == "created" {
			ev.RepositoriesAdded = nonNil(p.Repositories)
		}
		if ev.AccountLogin == "" || (ev.AccountType != "Organization" && ev.AccountType != "User") {
			return Result{}, fmt.Errorf("%w: installation account missing", ErrMalformed)
		}
		for _, repo := range append(append([]Repository{}, ev.RepositoriesAdded...), ev.RepositoriesRemoved...) {
			if repo.ID <= 0 || !repoName.MatchString(repo.FullName) {
				return Result{}, fmt.Errorf("%w: repository %q", ErrMalformed, repo.FullName)
			}
		}
		data, err := json.Marshal(ev)
		if err != nil {
			return Result{}, err
		}
		r.Messages = []Message{{Topic: TopicInstallationEvents, OrderingKey: r.TenantID, DeliveryID: delivery,
			TenantID: r.TenantID, Schema: "installation_event/1.0", Data: data}}

	default:
		r.Ignored = "event_not_handled"
	}
	return r, nil
}

func prMessage(ev PrEvent) (Message, error) {
	if !repoName.MatchString(ev.Repo) || ev.PRNumber < 1 || !sha1Hex.MatchString(ev.HeadSHA) {
		return Message{}, fmt.Errorf("%w: repo %q, pr %d, head %q", ErrMalformed, ev.Repo, ev.PRNumber, ev.HeadSHA)
	}
	data, err := json.Marshal(ev)
	if err != nil {
		return Message{}, err
	}
	return Message{Topic: TopicPrEvents, OrderingKey: fmt.Sprintf("%s/%s#%d", ev.TenantID, ev.Repo, ev.PRNumber),
		DeliveryID: ev.DeliveryID, TenantID: ev.TenantID, Schema: "pr_event/1.0", Data: data}, nil
}

// closedKeys reads a closed PR's merge and close facts. GitHub fills merge_commit_sha for an
// unmerged PR too (its test merge), so it is kept only when the PR was merged.
func closedKeys(p payload) (*prClosed, error) {
	c := &prClosed{Merged: p.PullRequest.Merged}
	var err error
	if c.ClosedAt, err = utcTime(p.PullRequest.ClosedAt); err != nil {
		return nil, err
	}
	if c.Merged {
		if c.MergedAt, err = utcTime(p.PullRequest.MergedAt); err != nil {
			return nil, err
		}
		c.MergeCommitSHA = p.PullRequest.MergeCommitSHA
		if c.MergedAt == nil || c.MergeCommitSHA == nil || !sha1Hex.MatchString(*c.MergeCommitSHA) {
			return nil, fmt.Errorf("%w: merged PR without merged_at or merge_commit_sha", ErrMalformed)
		}
	}
	return c, nil
}

// utcTime normalises one of GitHub's timestamps to RFC 3339 in UTC; null stays null.
func utcTime(s *string) (*string, error) {
	if s == nil || *s == "" {
		return nil, nil
	}
	t, err := time.Parse(time.RFC3339, *s)
	if err != nil {
		return nil, fmt.Errorf("%w: time %q", ErrMalformed, *s)
	}
	out := t.UTC().Format(time.RFC3339)
	return &out, nil
}

func outcomeMessage(ev OutcomeEvent) (Message, error) {
	if !repoName.MatchString(ev.Repo) {
		return Message{}, fmt.Errorf("%w: repo %q", ErrMalformed, ev.Repo)
	}
	switch ev.Kind {
	case "pr_closed", "pr_reopened":
		if ev.PRNumber < 1 || !sha1Hex.MatchString(ev.HeadSHA) || ev.BaseRef == "" || ev.DefaultBranch == "" {
			return Message{}, fmt.Errorf("%w: pr %d, head %q, base %q, default branch %q", ErrMalformed,
				ev.PRNumber, ev.HeadSHA, ev.BaseRef, ev.DefaultBranch)
		}
	case "push":
		if !sha1Hex.MatchString(ev.Before) || !sha1Hex.MatchString(ev.After) {
			return Message{}, fmt.Errorf("%w: push %q..%q", ErrMalformed, ev.Before, ev.After)
		}
		for _, s := range ev.CommitSHAs {
			if !sha1Hex.MatchString(s) {
				return Message{}, fmt.Errorf("%w: commit %q", ErrMalformed, s)
			}
		}
	case "check_suite":
		if !sha1Hex.MatchString(ev.HeadSHA) {
			return Message{}, fmt.Errorf("%w: check suite head %q", ErrMalformed, ev.HeadSHA)
		}
	}
	data, err := json.Marshal(ev)
	if err != nil {
		return Message{}, err
	}
	return Message{Topic: TopicOutcomeEvents, OrderingKey: ev.TenantID + "/" + ev.Repo,
		DeliveryID: ev.DeliveryID, TenantID: ev.TenantID, Schema: "outcome_event/1.0", Data: data}, nil
}

// nonNil keeps an empty list as [] in JSON: the contract requires the key.
func nonNil(r []Repository) []Repository {
	if r == nil {
		return []Repository{}
	}
	return r
}
