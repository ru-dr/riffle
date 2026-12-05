// riffle-setup installs Riffle: on your own Google Cloud project and GitHub App (cloud), or on this machine with
// Docker (local). It asks its questions, then runs named, resumable steps in the order of infra/README.md.
//
//	riffle-setup [cloud|local|status|destroy] [--dry-run] [--answers FILE] [--from STEP] [--yes] [--help]
//
// Usually started through ./setup.sh at the repository root.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/charmbracelet/x/term"
	"github.com/ru-dr/riffle/tools/setup/internal/core"
	"github.com/ru-dr/riffle/tools/setup/internal/plain"
	"github.com/ru-dr/riffle/tools/setup/internal/steps"
	"github.com/ru-dr/riffle/tools/setup/internal/tui"
)

const usage = `Usage: ./setup.sh [cloud|local|status|destroy] [options]

Modes
  cloud        Deploy Riffle to your Google Cloud project, deployed by Argo CD from your fork
  local        Run the local stack with Docker (make bootstrap up seed)
  status       Show finished steps, saved answers (secrets hidden) and the cluster's applications
  destroy      Print the teardown commands for a cloud installation, in order (runs nothing)
  (none)       Choose on the welcome screen

Options
  --answers FILE   Non-interactive: read every answer from an env file (see infra/setup/answers.example.env);
                   fails listing the answers that are missing or invalid
  --dry-run        Print every command instead of running it; changes nothing
  --yes, -y        Do not ask before terraform apply, git push, gh variable set or the image build
  --from STEP      Start at STEP and rerun every step after it, even if finished
  --help, -h       This text

Cloud steps (for --from)
  preflight project apis state-bucket config platform github-app secrets webhook
  repo-vars images manifests push credentials argocd verify
Local steps
  local-tools local-env local-bootstrap local-up local-seed

Files (all gitignored)
  .riffle/setup.env          your answers, including secrets (0600)
  .riffle/state.<mode>       finished steps
  .riffle/logs/<step>.log    what each step ran and printed

The full-screen interface is used on a terminal; --answers, NO_COLOR, TERM=dumb or no terminal give plain lines.
`

type options struct {
	mode, answers, from string
	dry, yes            bool
}

func parse(args []string) (options, error) {
	var o options
	for i := 0; i < len(args); i++ {
		a := args[i]
		next := func() (string, error) {
			if i+1 >= len(args) {
				return "", fmt.Errorf("%s needs a value", a)
			}
			i++
			return args[i], nil
		}
		var err error
		switch {
		case a == "cloud" || a == "local" || a == "status" || a == "destroy":
			o.mode = a
		case a == "--dry-run":
			o.dry = true
		case a == "--yes" || a == "-y":
			o.yes = true
		case a == "--resume":
		case a == "--from":
			o.from, err = next()
		case strings.HasPrefix(a, "--from="):
			o.from = strings.TrimPrefix(a, "--from=")
		case a == "--answers":
			o.answers, err = next()
		case strings.HasPrefix(a, "--answers="):
			o.answers = strings.TrimPrefix(a, "--answers=")
		case a == "--help" || a == "-h":
			return o, errHelp
		default:
			return o, fmt.Errorf("unknown argument: %s (see ./setup.sh --help)", a)
		}
		if err != nil {
			return o, err
		}
	}
	return o, nil
}

var errHelp = errors.New("help")

// tracker is the step list part of both interfaces (plain.UI and tui.App).
type tracker interface {
	core.UI
	Plan(steps []core.Step, done func(string) bool)
	Start(i, n int, s core.Step)
	Done(i, n int, s core.Step, d time.Duration, note string)
	Failed(s core.Step, err error, logPath, rerun string, canSkip bool) string
}

// teeUI copies every line and all command output of the current step to its log file.
type teeUI struct {
	tracker
	mu sync.Mutex
	f  io.Writer
}

func (t *teeUI) file() io.Writer {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.f == nil {
		return io.Discard
	}
	return t.f
}
func (t *teeUI) setFile(w io.Writer) { t.mu.Lock(); t.f = w; t.mu.Unlock() }
func (t *teeUI) Info(m string)       { fmt.Fprintln(t.file(), "- "+m); t.tracker.Info(m) }
func (t *teeUI) Warn(m string)       { fmt.Fprintln(t.file(), "! "+m); t.tracker.Warn(m) }
func (t *teeUI) OK(m string)         { fmt.Fprintln(t.file(), "[ok] "+m); t.tracker.OK(m) }
func (t *teeUI) Command(c string)    { fmt.Fprintln(t.file(), "$ "+c); t.tracker.Command(c) }
func (t *teeUI) Log() io.Writer      { return io.MultiWriter(t.file(), t.tracker.Log()) }

// always run on every pass, finished or not (as in setup.sh).
var always = map[string]bool{"preflight": true, "config": true, "verify": true, "local-tools": true}

// skippable steps may be skipped after a failure without breaking a later step.
var skippable = map[string]bool{"verify": true, "repo-vars": true}

func repoRoot() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "infra", "configure.sh")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", errors.New("run riffle-setup inside a clone of Riffle")
		}
		dir = parent
	}
}

func version(root string) string {
	out, err := exec.Command("git", "-C", root, "describe", "--tags", "--match", "v[0-9]*", "--always", "--dirty").Output()
	if err != nil {
		return "unknown"
	}
	return strings.TrimSpace(string(out))
}

func main() {
	o, err := parse(os.Args[1:])
	if errors.Is(err, errHelp) {
		fmt.Print(usage)
		return
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	os.Exit(run(o))
}

func run(o options) int {
	root, err := repoRoot()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	dir := filepath.Join(root, ".riffle")
	if v := os.Getenv("RIFFLE_DIR"); v != "" {
		dir = v
	}
	answersPath := filepath.Join(dir, "setup.env")
	a, err := core.LoadAnswers(answersPath)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	if o.answers != "" {
		if _, err := os.Stat(o.answers); err != nil {
			fmt.Fprintln(os.Stderr, "answers file not found:", o.answers)
			return 2
		}
		in, err := core.LoadAnswers(o.answers)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 2
		}
		for k, v := range in {
			a[k] = v
		}
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	ver := version(root)
	tty := term.IsTerminal(os.Stdin.Fd()) && term.IsTerminal(os.Stdout.Fd())
	full := tty && o.answers == "" && os.Getenv("NO_COLOR") == "" && os.Getenv("TERM") != "dumb"

	save := func() {
		if !o.dry && (o.mode == "cloud" || o.mode == "") && len(a) > 0 {
			_ = os.MkdirAll(dir, 0o700)
			_ = a.Save(answersPath)
		}
	}

	if !full {
		if o.mode == "" {
			fmt.Fprintln(os.Stderr, "say which mode: ./setup.sh cloud, local, status or destroy (or run it on a terminal)")
			return 2
		}
		ui := plain.New(a, o.yes, o.dry, o.answers != "")
		fmt.Printf("\nRiffle setup  version %s  (Self-hosted PR risk ranking)\n", ver)
		code := work(ctx, o, root, dir, answersPath, ver, a, ui, func() []string { return ui.Missing() })
		if ctx.Err() != nil {
			save()
			fmt.Fprintf(os.Stderr, "\ninterrupted; run ./setup.sh %s again to resume\n", o.mode)
			return 130
		}
		return code
	}

	app := tui.New(a, tui.Options{Version: ver, Mode: o.mode, DryRun: o.dry, Yes: o.yes, Interrupt: func() { cancel(); save() }})
	code := 0
	if err := app.Run(func() {
		mode, dry, err := app.ChooseMode()
		if err != nil {
			code = 130
			return
		}
		o.mode, o.dry = mode, dry
		code = work(ctx, o, root, dir, answersPath, ver, a, app, nil)
		if code == 0 {
			app.Finish(nil)
		} else if code != 130 {
			app.Finish(fmt.Errorf("stopped; resume with ./setup.sh %s", o.mode))
		}
	}); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	if ctx.Err() != nil {
		fmt.Printf("Stopped. Progress is saved; run ./setup.sh %s to resume.\n", o.mode)
		return 130
	}
	if o.mode == "cloud" && code == 0 {
		printTail(filepath.Join(dir, "logs", "verify.log"), 30)
	}
	if code == 0 && o.mode != "" && !o.dry {
		fmt.Printf("riffle-setup %s finished. Logs: %s\n", o.mode, filepath.Join(dir, "logs"))
	}
	return code
}

func printTail(path string, n int) {
	b, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var keep []string
	for _, l := range strings.Split(strings.TrimRight(string(b), "\n"), "\n") {
		if strings.HasPrefix(l, "- ") || strings.HasPrefix(l, "[ok] ") || strings.HasPrefix(l, "! ") {
			keep = append(keep, l)
		}
	}
	if len(keep) > n {
		keep = keep[len(keep)-n:]
	}
	fmt.Println(strings.Join(keep, "\n"))
}

// work asks the questions and runs the steps of o.mode. It returns the exit code.
func work(ctx context.Context, o options, root, dir, answersPath, ver string, a core.Answers, ui tracker,
	missing func() []string) int {
	t := &teeUI{tracker: ui}
	c := &core.Ctx{Root: root, Dir: dir, A: a, UI: t, DryRun: o.dry, Yes: o.yes, Version: ver,
		R: &core.Runner{Root: root, DryRun: o.dry, UI: t}}
	fail := func(err error) int {
		if errors.Is(err, tui.ErrQuit) || ctx.Err() != nil {
			return 130
		}
		t.Warn(err.Error())
		return 1
	}
	switch o.mode {
	case "status":
		if err := steps.Status(ctx, c); err != nil {
			return fail(err)
		}
		return 0
	case "destroy":
		if err := steps.Destroy(ctx, c); err != nil {
			return fail(err)
		}
		return 0
	}

	var list []core.Step
	var questions []steps.QuestionSection
	if o.mode == "cloud" {
		list, questions = steps.Cloud(), steps.CloudQuestions()
	} else {
		list, questions = steps.Local(), steps.LocalQuestions()
	}
	if o.from != "" {
		found := false
		for _, s := range list {
			found = found || s.ID == o.from
		}
		if !found {
			ids := make([]string, len(list))
			for i, s := range list {
				ids[i] = s.ID
			}
			return fail(fmt.Errorf("unknown step for --from: %s (steps: %s)", o.from, strings.Join(ids, " ")))
		}
	}
	if !o.dry {
		if err := os.MkdirAll(filepath.Join(dir, "logs"), 0o700); err != nil {
			return fail(err)
		}
		_ = os.Chmod(dir, 0o700)
	}
	state := core.LoadState(filepath.Join(dir, "state."+o.mode))
	if o.dry {
		state = core.LoadState(os.DevNull)
	}
	ui.Plan(list, state.Done)
	if o.dry {
		t.Info("Dry run: commands are printed, nothing is changed.")
	}

	rerun := func(id string) string {
		s := "./setup.sh " + o.mode
		if o.answers != "" {
			s += " --answers " + o.answers
		}
		return s + " --from " + id
	}
	runStep := func(i int, s core.Step) int {
		for {
			ui.Start(i, len(list), s)
			logPath := filepath.Join(dir, "logs", s.ID+".log")
			var f *os.File
			if !o.dry {
				var err error
				if f, err = os.OpenFile(logPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600); err != nil {
					return fail(err)
				}
				t.setFile(f)
			}
			t0 := time.Now()
			err := s.Run(ctx, c)
			t.setFile(nil)
			if f != nil {
				f.Close()
			}
			if err == nil {
				if !o.dry {
					if err := state.Mark(s.ID); err != nil {
						return fail(err)
					}
				}
				ui.Done(i, len(list), s, time.Since(t0), "")
				return 0
			}
			if errors.Is(err, tui.ErrQuit) || ctx.Err() != nil {
				return 130
			}
			switch ui.Failed(s, err, logPath, rerun(s.ID), skippable[s.ID]) {
			case "retry":
				continue
			case "skip":
				t.Warn(s.Title + " skipped")
				ui.Done(i, len(list), s, 0, "before --from")
				return 0
			default:
				return 1
			}
		}
	}

	// The tools come first: questions are pointless without them.
	first := 0
	if len(list) > 0 && always[list[0].ID] {
		if code := runStep(0, list[0]); code != 0 {
			return code
		}
		first = 1
	}

	for _, q := range questions {
		if err := ui.Ask(q.Title, q.Fields); err != nil {
			return fail(err)
		}
	}
	if missing != nil {
		if m := missing(); len(m) > 0 {
			return fail(fmt.Errorf("answers missing or invalid in %s:\n  %s", o.answers, strings.Join(m, "\n  ")))
		}
	}
	if o.mode == "cloud" {
		if !o.dry {
			if err := a.Save(answersPath); err != nil {
				return fail(err)
			}
			t.Warn(".riffle/setup.env holds secrets (mode 0600, gitignored). Keep it private; delete it when you no longer need to rerun.")
		}
		ok, err := t.Confirm("Start? Every step asks again before terraform apply, git push, repository variables and the image build.")
		if err != nil {
			return fail(err)
		}
		if !ok {
			t.Info("stopped before any change")
			return 130
		}
	}

	past := o.from == ""
	for i := first; i < len(list); i++ {
		s := list[i]
		if o.from != "" && s.ID == o.from {
			past = true
		}
		if !past && s.ID != "config" {
			ui.Done(i, len(list), s, 0, "before --from")
			continue
		}
		if o.from == "" && state.Done(s.ID) && !always[s.ID] {
			ui.Done(i, len(list), s, 0, "done")
			continue
		}
		if code := runStep(i, s); code != 0 {
			return code
		}
	}
	return 0
}
