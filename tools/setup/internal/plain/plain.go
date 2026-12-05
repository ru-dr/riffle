// Package plain is the line-mode user interface of riffle-setup: for --answers, CI, NO_COLOR and pipes.
// It prints one line per event, never redraws, and only reads the terminal when it is one.
package plain

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/charmbracelet/x/term"
	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// UI implements core.UI on plain lines.
type UI struct {
	A              core.Answers
	Yes, DryRun    bool
	NonInteractive bool      // --answers: never prompt; record what is missing
	TTY            bool      // stdin and stdout are a terminal
	Out, Err       io.Writer // default os.Stdout, os.Stderr
	In             io.Reader // default os.Stdin

	missing []string
	in      *bufio.Reader
	shown   map[string]bool
}

// New returns a plain UI on the process's standard streams.
func New(a core.Answers, yes, dry, nonInteractive bool) *UI {
	tty := term.IsTerminal(os.Stdin.Fd()) && term.IsTerminal(os.Stdout.Fd())
	return &UI{A: a, Yes: yes, DryRun: dry, NonInteractive: nonInteractive, TTY: tty,
		Out: os.Stdout, Err: os.Stderr, In: os.Stdin}
}

func (u *UI) out() io.Writer { return orDefault(u.Out, os.Stdout) }
func (u *UI) err() io.Writer { return orDefault(u.Err, os.Stderr) }
func orDefault(w, d io.Writer) io.Writer {
	if w == nil {
		return d
	}
	return w
}

func (u *UI) Info(msg string)    { fmt.Fprintln(u.out(), "- "+msg) }
func (u *UI) Warn(msg string)    { fmt.Fprintln(u.err(), "! "+msg) }
func (u *UI) OK(msg string)      { fmt.Fprintln(u.out(), "[ok] "+msg) }
func (u *UI) Command(cmd string) { fmt.Fprintln(u.out(), "  $ "+cmd) }

// Log is where command output goes besides the step log: shown in a dry run (generated files), hidden otherwise.
func (u *UI) Log() io.Writer {
	if u.DryRun {
		return u.out()
	}
	return io.Discard
}

func (u *UI) reader() *bufio.Reader {
	if u.in == nil {
		u.in = bufio.NewReader(orDefault2(u.In))
	}
	return u.in
}
func orDefault2(r io.Reader) io.Reader {
	if r == nil {
		return os.Stdin
	}
	return r
}

func (u *UI) line(prompt string) (string, error) {
	fmt.Fprint(u.err(), prompt)
	s, err := u.reader().ReadString('\n')
	if err != nil && s == "" {
		return "", fmt.Errorf("no answer (input closed): %w", err)
	}
	return strings.TrimSpace(s), nil
}

// Confirm: yes in a dry run (shown) and with --yes; otherwise asks y/N, or fails without a terminal.
func (u *UI) Confirm(q string) (bool, error) {
	switch {
	case u.DryRun:
		u.Info("(dry run) would ask: " + q)
		return true, nil
	case u.Yes:
		u.Info(q + " yes (--yes)")
		return true, nil
	case !u.TTY:
		return false, fmt.Errorf("needs confirmation: %s (pass --yes to run unattended)", q)
	}
	a, err := u.line("? " + q + " [y/N] ")
	if err != nil {
		return false, err
	}
	switch strings.ToLower(a) {
	case "y", "yes":
		return true, nil
	}
	return false, nil
}

func asked(f core.Field, a core.Answers) bool { return f.When == nil || f.When(a) }

func valid(f core.Field, v string) error {
	if v == "" {
		if f.Optional {
			return nil
		}
		return errors.New("missing")
	}
	if f.Kind == core.Choice && len(f.Options) > 0 {
		for _, o := range f.Options {
			if o == v {
				return nil
			}
		}
		return fmt.Errorf("one of %s", strings.Join(f.Options, ", "))
	}
	if f.Kind == core.YesNo && v != "yes" && v != "no" {
		return errors.New("yes or no")
	}
	if f.Validate != nil {
		return f.Validate(v)
	}
	return nil
}

func def(f core.Field, a core.Answers) string {
	if f.Default != nil {
		return f.Default(a)
	}
	return ""
}

// Ask fills the section's fields into the answers. Non-interactive: a given answer must be valid, a missing one
// takes its default; every problem is collected for Missing. Interactive: prompts with the saved value or default.
func (u *UI) Ask(section string, fields []core.Field) error {
	for _, f := range fields {
		if !asked(f, u.A) {
			continue
		}
		cur := u.A.Get(f.Key)
		if u.NonInteractive {
			if cur == "" {
				cur = def(f, u.A)
			}
			if err := valid(f, cur); err != nil {
				u.missing = append(u.missing, fmt.Sprintf("%s: %v", f.Key, explain(f, err)))
				continue
			}
			u.A.Set(f.Key, cur)
			continue
		}
		if !u.TTY {
			return errors.New("no terminal: pass --answers FILE (and --yes) to run unattended")
		}
		if u.shown == nil {
			u.shown = map[string]bool{}
		}
		if !u.shown[section] {
			fmt.Fprintf(u.err(), "\n%s\n", section)
			u.shown[section] = true
		}
		if cur == "" {
			cur = def(f, u.A)
		}
		for {
			v, err := u.prompt(f, cur)
			if err != nil {
				return err
			}
			if err := valid(f, v); err != nil {
				u.Warn(explain(f, err))
				continue
			}
			u.A.Set(f.Key, v)
			break
		}
	}
	return nil
}

func explain(f core.Field, err error) string {
	if err.Error() == "missing" && f.Help != "" {
		return "missing (" + f.Help + ")"
	}
	return err.Error()
}

func (u *UI) prompt(f core.Field, cur string) (string, error) {
	switch f.Kind {
	case core.Secret:
		hint := ""
		if cur != "" {
			hint = " [saved]"
		}
		fmt.Fprintf(u.err(), "? %s%s: ", f.Title, hint)
		b, err := term.ReadPassword(os.Stdin.Fd())
		fmt.Fprintln(u.err())
		if err != nil {
			return "", err
		}
		if v := strings.TrimSpace(string(b)); v != "" {
			return v, nil
		}
		return cur, nil
	case core.Choice, core.YesNo:
		opts := f.Options
		if f.Kind == core.YesNo {
			opts = []string{"yes", "no"}
		}
		fmt.Fprintf(u.err(), "? %s\n", f.Title)
		for i, o := range opts {
			d := ""
			if o == cur {
				d = " (default)"
			}
			fmt.Fprintf(u.err(), "    %d) %s%s\n", i+1, o, d)
		}
		v, err := u.line(fmt.Sprintf("  choice [%s]: ", cur))
		if err != nil || v == "" {
			return cur, err
		}
		if n, e := strconv.Atoi(v); e == nil && n >= 1 && n <= len(opts) {
			return opts[n-1], nil
		}
		return v, nil
	default:
		hint := ""
		if cur != "" {
			hint = " [" + cur + "]"
		}
		v, err := u.line(fmt.Sprintf("? %s%s: ", f.Title, hint))
		if err != nil || v == "" {
			return cur, err
		}
		return v, nil
	}
}

// Missing is every answer that was missing or invalid in non-interactive mode, as "KEY: reason".
func (u *UI) Missing() []string { return u.missing }

// Plan prints the step list with done marks.
func (u *UI) Plan(steps []core.Step, done func(string) bool) {
	fmt.Fprintln(u.out(), "\nPlan")
	for i, s := range steps {
		m := "[  ]"
		if done(s.ID) {
			m = "[ok]"
		}
		fmt.Fprintf(u.out(), "  %s [%d/%d] %s\n", m, i+1, len(steps), title(s))
	}
}

func title(s core.Step) string {
	if s.Estimate != "" {
		return s.Title + " (" + s.Estimate + ")"
	}
	return s.Title
}

// Start announces a step.
func (u *UI) Start(i, n int, s core.Step) {
	fmt.Fprintf(u.out(), "\n[..] [%d/%d] %s\n", i+1, n, title(s))
}

// Done marks a step finished; note is "" or e.g. "done", "before --from".
func (u *UI) Done(i, n int, s core.Step, d time.Duration, note string) {
	mark := "[ok]"
	if note == "" {
		note = fmt.Sprintf("%ds", int(d.Seconds()))
	} else if note == "before --from" {
		mark = "[skip]"
	}
	fmt.Fprintf(u.out(), "%s [%d/%d] %s (%s)\n", mark, i+1, n, s.Title, note)
}

// Failed shows the error, the log's last lines and how to resume, and returns "quit": line mode never retries.
func (u *UI) Failed(s core.Step, err error, logPath, rerun string, canSkip bool) string {
	fmt.Fprintf(u.err(), "[FAIL] %s failed: %v\n", s.Title, err)
	if b, e := os.ReadFile(logPath); e == nil && len(b) > 0 {
		lines := strings.Split(strings.TrimRight(string(b), "\n"), "\n")
		if len(lines) > 25 {
			lines = lines[len(lines)-25:]
		}
		fmt.Fprintf(u.err(), "  last lines of %s:\n", logPath)
		for _, l := range lines {
			fmt.Fprintln(u.err(), "    "+l)
		}
	}
	fmt.Fprintf(u.err(), "\n  Fix the cause, then rerun from this step:  %s\n", rerun)
	return "quit"
}

// Box prints a titled block of lines.
func (u *UI) Box(lines []string) {
	fmt.Fprintln(u.out(), "+---")
	for _, l := range lines {
		fmt.Fprintln(u.out(), "| "+l)
	}
	fmt.Fprintln(u.out(), "+---")
}
