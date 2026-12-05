// Package core holds the contract every part of the setup wizard builds on: answers, step state,
// the command runner, the UI interface the steps talk to, and the step type.
package core

import (
	"context"
	"io"
)

// UI is how a step talks to the person running setup. The TUI (internal/tui) and the plain line
// mode (internal/plain) both implement it. Steps never print directly.
type UI interface {
	Info(msg string)    // a neutral line
	Warn(msg string)    // something to notice, not fatal
	OK(msg string)      // a success line inside a step
	Command(cmd string) // a command about to run (or, in dry run, that would run)
	// Confirm asks a yes/no question. With --yes it returns true without asking; in dry run it
	// returns true and the UI shows "(dry run) would ask: ...".
	Confirm(question string) (bool, error)
	// Ask fills in missing answers. Each Field says how to ask; the UI writes results into Answers.
	Ask(section string, fields []Field) error
	// Log returns a writer for the step's raw command output (the TUI shows it in the log pane).
	Log() io.Writer
}

// FieldKind says how a Field is asked.
type FieldKind int

const (
	Text   FieldKind = iota
	Secret           // read without echo
	Choice           // one of Options
	YesNo
)

// Field is one question. Key is the answers key (e.g. GCP_PROJECT).
type Field struct {
	Key      string
	Title    string
	Help     string
	Kind     FieldKind
	Options  []string
	Default  func(a Answers) string // may be nil
	Validate func(v string) error   // may be nil
	Optional bool
	When     func(a Answers) bool // ask only when true; nil means always
}

// Step is one named, idempotent, resumable unit of work.
type Step struct {
	ID       string // e.g. "platform"; used by --from and the state file
	Title    string // e.g. "Platform: Terraform"
	Estimate string // e.g. "about 25 minutes"; may be empty
	Run      func(ctx context.Context, c *Ctx) error
}

// Ctx is what a step gets.
type Ctx struct {
	Root    string  // repository root
	Dir     string  // .riffle directory (0700)
	A       Answers // answers, loaded/saved by the caller
	R       *Runner
	UI      UI
	DryRun  bool
	Yes     bool
	Version string
	// TF caches `terraform output -json` per root ("platform", "bootstrap"); steps fill it via TFOutputs.
	TF map[string]map[string]any
}
