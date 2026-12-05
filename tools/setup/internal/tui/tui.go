// Package tui is the full-screen user interface of riffle-setup (Bubble Tea, Bubbles, Lip Gloss and Huh): a welcome
// screen with the logo and the mode menu, forms for the answers, and the running view, a step list on the left and
// the live log on the right. It implements core.UI. The steps run in their own goroutine and talk to the screen
// through messages; questions, confirmations and failure choices block that goroutine until the person answers.
package tui

import (
	"bytes"
	"errors"
	"io"
	"sync"
	"time"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// ErrQuit is returned to the steps' goroutine when the person quits (Ctrl+C or q).
var ErrQuit = errors.New("stopped by the user")

// Options configure the App.
type Options struct {
	Version   string
	Mode      string // preselected: cloud, local, status, destroy; "" shows the menu with cloud first
	DryRun    bool
	Yes       bool
	Interrupt func() // called once on Ctrl+C before the screen closes: cancel the steps, save the answers
}

// App is the running program. Create it with New, then Run.
type App struct {
	A    core.Answers
	opts Options
	p    *tea.Program
	quit chan struct{}
	once sync.Once

	mu      sync.Mutex
	partial bytes.Buffer // a log line not finished yet
	summary []string
}

// New returns an App filling answers into a.
func New(a core.Answers, o Options) *App {
	app := &App{A: a, opts: o, quit: make(chan struct{})}
	app.p = tea.NewProgram(newModel(app), tea.WithAltScreen(), tea.WithMouseCellMotion())
	return app
}

// Run shows the screen and runs work in its own goroutine; it returns when the screen closes. work should call
// ChooseMode first, then use the App as core.UI, and end with Finish.
func (a *App) Run(work func()) error {
	go work()
	_, err := a.p.Run()
	a.stop()
	return err
}

func (a *App) stop() { a.once.Do(func() { close(a.quit) }) }

func (a *App) send(m tea.Msg) {
	select {
	case <-a.quit:
	default:
		a.p.Send(m)
	}
}

// wait blocks for a reply, or returns false once the person quit.
func wait[T any](a *App, ch chan T) (T, bool) {
	select {
	case v := <-ch:
		return v, true
	case <-a.quit:
		var zero T
		return zero, false
	}
}

// ChooseMode shows the welcome screen and the mode menu; it returns the mode and the dry-run toggle.
func (a *App) ChooseMode() (mode string, dry bool, err error) {
	ch := make(chan modeChoice, 1)
	a.send(menuMsg{reply: ch})
	c, ok := wait(a, ch)
	if !ok {
		return "", false, ErrQuit
	}
	a.opts.DryRun = c.dry
	return c.mode, c.dry, nil
}

// ---- core.UI ----

func (a *App) line(kind lineKind, s string) { a.send(lineMsg{kind: kind, text: s}) }

func (a *App) Info(msg string)    { a.line(kInfo, msg) }
func (a *App) Warn(msg string)    { a.line(kWarn, msg) }
func (a *App) OK(msg string)      { a.line(kOK, msg) }
func (a *App) Command(cmd string) { a.line(kCmd, cmd) }

// Confirm asks in a dialog; yes without asking in a dry run (shown) and with --yes.
func (a *App) Confirm(q string) (bool, error) {
	switch {
	case a.opts.DryRun:
		a.Info("(dry run) would ask: " + q)
		return true, nil
	case a.opts.Yes:
		a.Info(q + " yes (--yes)")
		return true, nil
	}
	ch := make(chan bool, 1)
	a.send(confirmMsg{q: q, reply: ch})
	v, ok := wait(a, ch)
	if !ok {
		return false, ErrQuit
	}
	return v, nil
}

// Ask shows a form for the section's fields in the right pane.
func (a *App) Ask(section string, fields []core.Field) error {
	ch := make(chan error, 1)
	a.send(askMsg{section: section, fields: fields, reply: ch})
	v, ok := wait(a, ch)
	if !ok {
		return ErrQuit
	}
	return v
}

// Log is a writer whose lines appear in the log pane.
func (a *App) Log() io.Writer { return logWriter{a} }

type logWriter struct{ a *App }

func (w logWriter) Write(p []byte) (int, error) {
	a := w.a
	a.mu.Lock()
	a.partial.Write(p)
	var lines []string
	for {
		b := a.partial.Bytes()
		i := bytes.IndexByte(b, '\n')
		if i < 0 {
			break
		}
		lines = append(lines, string(bytes.TrimRight(b[:i], "\r")))
		a.partial.Next(i + 1)
	}
	a.mu.Unlock()
	for _, l := range lines {
		a.line(kRaw, l)
	}
	return len(p), nil
}

// ---- step tracking (the same methods as plain.UI) ----

// Plan sets the step list.
func (a *App) Plan(steps []core.Step, done func(string) bool) {
	st := make([]stepView, len(steps))
	for i, s := range steps {
		st[i] = stepView{step: s}
		if done(s.ID) {
			st[i].status = sDone
		}
	}
	a.send(planMsg{steps: st})
}

// Start marks step i running.
func (a *App) Start(i, n int, s core.Step) { a.send(stepMsg{i: i, status: sRunning}) }

// Done marks step i finished; note is "" (ran), "done" (finished earlier) or "before --from" (skipped).
func (a *App) Done(i, n int, s core.Step, d time.Duration, note string) {
	st := sDone
	if note == "before --from" {
		st = sSkipped
	}
	a.send(stepMsg{i: i, status: st, dur: d, note: note})
}

// Failed shows the error and asks what to do: "retry", "skip" (only when canSkip) or "quit".
func (a *App) Failed(s core.Step, err error, logPath, rerun string, canSkip bool) string {
	ch := make(chan string, 1)
	a.send(failedMsg{title: s.Title, err: err.Error(), log: logPath, rerun: rerun, canSkip: canSkip, reply: ch})
	v, ok := wait(a, ch)
	if !ok {
		return "quit"
	}
	return v
}

// Finish ends the run: the screen shows "done" (or the error) until the person closes it. The final lines are
// printed again after the screen closes by whoever called Run, from Summary.
func (a *App) Finish(err error) {
	a.send(finishMsg{err: err})
}

// Box adds a framed block to the log pane and to the summary printed after the screen closes.
func (a *App) Box(lines []string) {
	a.mu.Lock()
	a.summary = append(a.summary, lines...)
	a.mu.Unlock()
	a.send(boxMsg{lines: lines})
}

// Summary is what Box collected, for printing after the screen closes.
func (a *App) Summary() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string(nil), a.summary...)
}
