// Package tfplan summarises `terraform show -json <plan>` without ever printing a value
// (port of infra/setup/tfplan_summary.py).
package tfplan

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

// Summary counts the resource changes of a plan per action. Destroys and Replaces list the addresses
// that would be destroyed or replaced.
type Summary struct {
	Add, Change, Destroy, Replace int
	Destroys, Replaces            []string

	risky []string // "replace addr" / "delete addr", in plan order, for String
}

type plan struct {
	ResourceChanges []struct {
		Address string `json:"address"`
		Change  struct {
			Actions []string `json:"actions"`
		} `json:"change"`
	} `json:"resource_changes"`
}

// Parse reads the JSON of `terraform show -json`. Only addresses and actions are decoded; values are ignored.
func Parse(planJSON []byte) (Summary, error) {
	var p plan
	if err := json.Unmarshal(planJSON, &p); err != nil {
		return Summary{}, fmt.Errorf("reading the plan JSON: %w", err)
	}
	var s Summary
	for _, rc := range p.ResourceChanges {
		acts := rc.Change.Actions
		if len(acts) == 0 || slices.Equal(acts, []string{"no-op"}) || slices.Equal(acts, []string{"read"}) {
			continue
		}
		addr := rc.Address
		if addr == "" {
			addr = "?"
		}
		kind := acts[0]
		if slices.Contains(acts, "delete") && slices.Contains(acts, "create") {
			kind = "replace"
		}
		switch kind {
		case "create":
			s.Add++
		case "update":
			s.Change++
		case "replace":
			s.Replace++
			s.Replaces = append(s.Replaces, addr)
			s.risky = append(s.risky, "replace "+addr)
		case "delete":
			s.Destroy++
			s.Destroys = append(s.Destroys, addr)
			s.risky = append(s.risky, "delete "+addr)
		}
	}
	return s, nil
}

// HasChanges reports whether the plan changes anything.
func (s Summary) HasChanges() bool {
	return s.Add+s.Change+s.Destroy+s.Replace > 0
}

// String is the same text tfplan_summary.py prints: the counts, then one indented line per risky resource.
func (s Summary) String() string {
	var b strings.Builder
	fmt.Fprintf(&b, "%d to create, %d to update, %d to replace, %d to destroy", s.Add, s.Change, s.Replace, s.Destroy)
	risky := s.risky
	if risky == nil { // a Summary built by hand: replaces, then destroys
		for _, a := range s.Replaces {
			risky = append(risky, "replace "+a)
		}
		for _, a := range s.Destroys {
			risky = append(risky, "delete "+a)
		}
	}
	for _, line := range risky {
		b.WriteString("\n  " + line)
	}
	return b.String()
}
