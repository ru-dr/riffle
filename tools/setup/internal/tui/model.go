package tui

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/charmbracelet/bubbles/help"
	"github.com/charmbracelet/bubbles/key"
	"github.com/charmbracelet/bubbles/spinner"
	"github.com/charmbracelet/bubbles/viewport"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/huh"
	"github.com/charmbracelet/lipgloss"
	"github.com/muesli/termenv"
	"github.com/ru-dr/riffle/tools/setup/internal/core"
	"github.com/ru-dr/riffle/tools/setup/internal/logo"
)

// ---- messages ----

type lineKind int

const (
	kRaw lineKind = iota
	kInfo
	kWarn
	kOK
	kCmd
)

type status int

const (
	sPending status = iota
	sRunning
	sDone
	sFailed
	sSkipped
)

type stepView struct {
	step   core.Step
	status status
	dur    time.Duration
	note   string
}

type modeChoice struct {
	mode string
	dry  bool
}

type (
	menuMsg struct{ reply chan modeChoice }
	lineMsg struct {
		kind lineKind
		text string
	}
	planMsg struct{ steps []stepView }
	stepMsg struct {
		i      int
		status status
		dur    time.Duration
		note   string
	}
	confirmMsg struct {
		q     string
		reply chan bool
	}
	askMsg struct {
		section string
		fields  []core.Field
		reply   chan error
	}
	failedMsg struct {
		title, err, log, rerun string
		canSkip                bool
		reply                  chan string
	}
	finishMsg struct{ err error }
	boxMsg    struct{ lines []string }
	pagerDone struct{}
)

// ---- styles ----

var (
	accent    = lipgloss.Color("#7c8ffc")
	dimSt     = lipgloss.NewStyle().Foreground(lipgloss.Color("244"))
	boldSt    = lipgloss.NewStyle().Bold(true)
	okSt      = lipgloss.NewStyle().Foreground(lipgloss.Color("42"))
	warnSt    = lipgloss.NewStyle().Foreground(lipgloss.Color("214"))
	errSt     = lipgloss.NewStyle().Foreground(lipgloss.Color("203"))
	accentSt  = lipgloss.NewStyle().Foreground(accent)
	panelSt   = lipgloss.NewStyle().Border(lipgloss.RoundedBorder()).BorderForeground(lipgloss.Color("238"))
	focusSt   = panelSt.BorderForeground(accent)
	titleBar  = lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("#f1f2f6")).Background(lipgloss.Color("#27187e")).Padding(0, 1)
	dialogSt  = lipgloss.NewStyle().Border(lipgloss.RoundedBorder()).BorderForeground(accent).Padding(1, 2)
	leftWidth = 38
)

// ---- keys ----

type keys struct {
	Up, Down, Enter, Dry, Quit, Scroll, Retry, Skip, Log, Yes, No key.Binding
	ctx                                                           *model
}

func newKeys(m *model) keys {
	return keys{
		Up:     key.NewBinding(key.WithKeys("up", "k"), key.WithHelp("↑/↓", "move")),
		Down:   key.NewBinding(key.WithKeys("down", "j")),
		Enter:  key.NewBinding(key.WithKeys("enter"), key.WithHelp("enter", "choose")),
		Dry:    key.NewBinding(key.WithKeys("d"), key.WithHelp("d", "dry run on/off")),
		Quit:   key.NewBinding(key.WithKeys("ctrl+c", "q"), key.WithHelp("q/ctrl+c", "quit (progress is saved)")),
		Scroll: key.NewBinding(key.WithKeys("pgup", "pgdown"), key.WithHelp("pgup/pgdn/wheel", "scroll log")),
		Retry:  key.NewBinding(key.WithKeys("r"), key.WithHelp("r", "retry")),
		Skip:   key.NewBinding(key.WithKeys("s"), key.WithHelp("s", "skip")),
		Log:    key.NewBinding(key.WithKeys("o"), key.WithHelp("o", "open log")),
		Yes:    key.NewBinding(key.WithKeys("y"), key.WithHelp("y", "yes")),
		No:     key.NewBinding(key.WithKeys("n"), key.WithHelp("n", "no")),
		ctx:    m,
	}
}

func (k keys) ShortHelp() []key.Binding {
	m := k.ctx
	switch {
	case m.screen == scrWelcome:
		return []key.Binding{k.Up, k.Enter, k.Dry, k.Quit}
	case m.failed != nil:
		b := []key.Binding{k.Retry}
		if m.failed.canSkip {
			b = append(b, k.Skip)
		}
		return append(b, k.Log, k.Quit)
	case m.confirm != nil:
		return []key.Binding{k.Yes, k.No, k.Quit}
	case m.form != nil:
		return []key.Binding{
			key.NewBinding(key.WithKeys("enter"), key.WithHelp("enter/tab", "next")),
			key.NewBinding(key.WithKeys("esc"), key.WithHelp("esc", "back")),
			key.NewBinding(key.WithKeys("ctrl+c"), key.WithHelp("ctrl+c", "quit (saved)")),
		}
	case m.finished:
		return []key.Binding{k.Scroll, key.NewBinding(key.WithKeys("q"), key.WithHelp("q/enter", "close"))}
	}
	return []key.Binding{k.Scroll, k.Quit}
}

func (k keys) FullHelp() [][]key.Binding { return [][]key.Binding{k.ShortHelp()} }

// ---- model ----

type screen int

const (
	scrWelcome screen = iota
	scrRun
)

var menu = []struct{ mode, title, desc string }{
	{"cloud", "Deploy to Google Cloud", "your GCP project and GitHub App; Argo CD deploys from your fork"},
	{"local", "Try it locally", "Docker on this machine: make bootstrap, up and seed"},
	{"status", "Status", "finished steps, saved answers (secrets hidden), the cluster"},
	{"destroy", "Teardown commands", "prints the teardown, in order; runs nothing"},
}

type model struct {
	app    *App
	screen screen
	w, h   int

	cursor int
	dry    bool
	menuCh chan modeChoice

	steps    []stepView
	lines    []string // rendered log lines
	vp       viewport.Model
	follow   bool
	spin     spinner.Model
	help     help.Model
	keys     keys
	section  string
	form     *huh.Form
	formVals map[string]*string
	ask      *askMsg
	confirm  *confirmMsg
	failed   *failedMsg
	finished bool
	finalErr error
}

func newModel(a *App) *model {
	m := &model{app: a, dry: a.opts.DryRun, follow: true}
	for i, o := range menu {
		if o.mode == a.opts.Mode {
			m.cursor = i
		}
	}
	m.spin = spinner.New(spinner.WithSpinner(spinner.Dot), spinner.WithStyle(accentSt))
	m.help = help.New()
	m.keys = newKeys(m)
	m.vp = viewport.New(80, 20)
	return m
}

func (m *model) Init() tea.Cmd { return m.spin.Tick }

func (m *model) rightWidth() int { return max(20, m.w-leftWidth-4) }
func (m *model) bodyHeight() int { return max(5, m.h-4) }

func (m *model) layout() {
	m.vp.Width = m.rightWidth()
	m.vp.Height = m.bodyHeight() - 2
	m.refresh()
	if m.form != nil {
		m.form = m.form.WithWidth(m.rightWidth()).WithHeight(m.bodyHeight() - 2)
	}
}

func (m *model) refresh() {
	w := m.vp.Width
	if w <= 0 {
		return
	}
	wrap := lipgloss.NewStyle().Width(w)
	var b strings.Builder
	start := max(0, len(m.lines)-3000)
	for _, l := range m.lines[start:] {
		b.WriteString(wrap.Render(l))
		b.WriteByte('\n')
	}
	m.vp.SetContent(b.String())
	if m.follow {
		m.vp.GotoBottom()
	}
}

func (m *model) add(kind lineKind, s string) {
	switch kind {
	case kInfo:
		if s == "" {
			m.lines = append(m.lines, "")
			return
		}
		s = dimSt.Render("• ") + s
	case kWarn:
		s = warnSt.Render("! " + s)
	case kOK:
		s = okSt.Render("✓ ") + s
	case kCmd:
		s = dimSt.Render("$ " + s)
	}
	m.lines = append(m.lines, s)
}

func (m *model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	var cmds []tea.Cmd
	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		m.w, m.h = msg.Width, msg.Height
		m.layout()
	case spinner.TickMsg:
		var c tea.Cmd
		m.spin, c = m.spin.Update(msg)
		cmds = append(cmds, c)
	case menuMsg:
		m.menuCh = msg.reply
	case lineMsg:
		m.add(msg.kind, msg.text)
		m.refresh()
	case boxMsg:
		box := lipgloss.NewStyle().Border(lipgloss.RoundedBorder()).BorderForeground(accent).Padding(0, 1).
			Render(strings.Join(msg.lines, "\n"))
		m.lines = append(m.lines, strings.Split(box, "\n")...)
		m.refresh()
	case planMsg:
		m.steps = msg.steps
	case stepMsg:
		if msg.i >= 0 && msg.i < len(m.steps) {
			m.steps[msg.i].status, m.steps[msg.i].dur, m.steps[msg.i].note = msg.status, msg.dur, msg.note
			if msg.status == sRunning {
				t := m.steps[msg.i].step.Title
				m.lines = append(m.lines, "", accentSt.Bold(true).Render(fmt.Sprintf("── [%d/%d] %s", msg.i+1, len(m.steps), t)))
				m.refresh()
			}
		}
	case confirmMsg:
		m.confirm = &msg
	case askMsg:
		m.startForm(msg)
		cmds = append(cmds, m.form.Init())
	case failedMsg:
		m.failed = &msg
		for i := range m.steps {
			if m.steps[i].status == sRunning {
				m.steps[i].status = sFailed
			}
		}
	case finishMsg:
		m.finished, m.finalErr = true, msg.err
		if msg.err != nil {
			m.add(kWarn, msg.err.Error())
		}
		m.refresh()
	case pagerDone:
	case tea.MouseMsg:
		if m.form == nil {
			var c tea.Cmd
			m.vp, c = m.vp.Update(msg)
			m.follow = m.vp.AtBottom()
			cmds = append(cmds, c)
		}
	case tea.KeyMsg:
		if c, done := m.key(msg); done {
			return m, c
		}
	}
	if m.form != nil {
		if _, isKey := msg.(tea.KeyMsg); !isKey {
			if c := m.updateForm(msg); c != nil {
				cmds = append(cmds, c)
			}
		}
	}
	return m, tea.Batch(cmds...)
}

func (m *model) interrupt() tea.Cmd {
	if m.app.opts.Interrupt != nil {
		m.app.opts.Interrupt()
	}
	m.app.stop()
	return tea.Quit
}

// key handles a key; done means the Update is over.
func (m *model) key(k tea.KeyMsg) (tea.Cmd, bool) {
	s := k.String()
	if s == "ctrl+c" {
		return m.interrupt(), true
	}
	if m.screen == scrWelcome {
		switch s {
		case "q", "esc":
			return m.interrupt(), true
		case "up", "k", "shift+tab":
			m.cursor = (m.cursor + len(menu) - 1) % len(menu)
		case "down", "j", "tab":
			m.cursor = (m.cursor + 1) % len(menu)
		case "d":
			m.dry = !m.dry
		case "enter", " ":
			if m.menuCh != nil {
				m.screen = scrRun
				m.menuCh <- modeChoice{mode: menu[m.cursor].mode, dry: m.dry}
				m.menuCh = nil
				m.layout()
			}
		}
		return nil, true
	}
	if m.form != nil {
		return m.updateForm(k), true
	}
	if m.confirm != nil {
		switch s {
		case "y", "Y", "enter":
			m.confirm.reply <- true
			m.add(kInfo, m.confirm.q+" yes")
			m.confirm = nil
			m.refresh()
		case "n", "N", "esc":
			m.confirm.reply <- false
			m.add(kInfo, m.confirm.q+" no")
			m.confirm = nil
			m.refresh()
		case "q":
			return m.interrupt(), true
		}
		return nil, true
	}
	if m.failed != nil {
		f := m.failed
		switch s {
		case "r":
			m.failed = nil
			f.reply <- "retry"
		case "s":
			if f.canSkip {
				m.failed = nil
				f.reply <- "skip"
			}
		case "o":
			return openLog(f.log), true
		case "q", "esc":
			f.reply <- "quit"
			m.failed = nil
			return m.interrupt(), true
		}
		return nil, true
	}
	if m.finished && (s == "q" || s == "enter" || s == "esc") {
		m.app.stop()
		return tea.Quit, true
	}
	if s == "q" {
		return m.interrupt(), true
	}
	var c tea.Cmd
	m.vp, c = m.vp.Update(k)
	m.follow = m.vp.AtBottom()
	return c, true
}

func openLog(path string) tea.Cmd {
	pager := os.Getenv("PAGER")
	if pager == "" {
		pager = "less"
	}
	args := strings.Fields(pager)
	if args[0] == "less" {
		args = append(args, "-R", "+G")
	}
	c := exec.Command(args[0], append(args[1:], path)...)
	return tea.ExecProcess(c, func(error) tea.Msg { return pagerDone{} })
}

// ---- view ----

func (m *model) View() string {
	if m.w == 0 {
		return ""
	}
	if m.screen == scrWelcome {
		return m.welcomeView()
	}
	header := titleBar.Render("Riffle setup") + " " + dimSt.Render(m.modeLabel())
	left := panelSt.Width(leftWidth).Height(m.bodyHeight() - 2).Render(m.stepsView())
	var right string
	rs := panelSt
	switch {
	case m.form != nil:
		rs = focusSt
		right = accentSt.Bold(true).Render(m.section) + "\n" + m.form.View()
	default:
		right = m.vp.View()
	}
	right = rs.Width(m.rightWidth()).Height(m.bodyHeight() - 2).Render(right)
	body := lipgloss.JoinHorizontal(lipgloss.Top, left, right)
	if d := m.dialog(); d != "" {
		body = lipgloss.Place(m.w, m.bodyHeight(), lipgloss.Center, lipgloss.Center, d,
			lipgloss.WithWhitespaceChars(" "))
	}
	return lipgloss.JoinVertical(lipgloss.Left, header, body, " "+m.help.View(m.keys))
}

func (m *model) modeLabel() string {
	l := menu[m.cursor].mode
	if m.dry {
		l += " · dry run: nothing is changed"
	}
	if m.app.opts.Version != "" {
		l += " · " + m.app.opts.Version
	}
	return l
}

func (m *model) dialog() string {
	switch {
	case m.confirm != nil:
		return dialogSt.Width(min(70, m.w-4)).Render(boldSt.Render(m.confirm.q) + "\n\n" +
			okSt.Render("[y] yes") + "    " + errSt.Render("[n] no"))
	case m.failed != nil:
		f := m.failed
		opts := "[r] retry"
		if f.canSkip {
			opts += "   [s] skip"
		}
		opts += "   [o] open log   [q] quit"
		return dialogSt.BorderForeground(lipgloss.Color("203")).Width(min(90, m.w-4)).Render(
			errSt.Bold(true).Render("✗ "+f.title+" failed") + "\n\n" + f.err + "\n\n" +
				dimSt.Render("log: "+f.log) + "\n" + dimSt.Render("later: "+f.rerun) + "\n\n" + boldSt.Render(opts))
	}
	return ""
}

func (m *model) stepsView() string {
	var b strings.Builder
	if len(m.steps) == 0 {
		return dimSt.Render("…")
	}
	for i, s := range m.steps {
		var icon string
		t := s.step.Title
		switch s.status {
		case sPending:
			icon = dimSt.Render("○")
			t = dimSt.Render(t)
		case sRunning:
			icon = m.spin.View()
			t = accentSt.Bold(true).Render(t)
		case sDone:
			icon = okSt.Render("✓")
		case sFailed:
			icon = errSt.Render("✗")
			t = errSt.Render(t)
		case sSkipped:
			icon = dimSt.Render("–")
			t = dimSt.Render(t)
		}
		n := dimSt.Render(fmt.Sprintf("%2d", i+1))
		line := fmt.Sprintf("%s %s %s", icon, n, t)
		b.WriteString(lipgloss.NewStyle().MaxWidth(leftWidth).Render(line) + "\n")
	}
	done := 0
	for _, s := range m.steps {
		if s.status == sDone || s.status == sSkipped {
			done++
		}
	}
	b.WriteString("\n" + dimSt.Render(fmt.Sprintf("%d of %d done", done, len(m.steps))))
	if m.finished {
		if m.finalErr == nil {
			b.WriteString("\n" + okSt.Bold(true).Render("Finished"))
		} else {
			b.WriteString("\n" + errSt.Bold(true).Render("Stopped"))
		}
	}
	return b.String()
}

func (m *model) welcomeView() string {
	var b strings.Builder
	art := logo.For(termenv.ColorProfile())
	if logo.Width() > m.w-4 {
		art = ""
	}
	b.WriteString(art)
	b.WriteString("\n" + boldSt.Render("Self-hosted PR risk ranking") + "  " + dimSt.Render("version "+m.app.opts.Version) + "\n\n")
	b.WriteString("What do you want to do?\n\n")
	for i, o := range menu {
		cur, t := "  ", o.title
		if i == m.cursor {
			cur, t = accentSt.Render("▸ "), accentSt.Bold(true).Render(t)
		}
		b.WriteString(cur + t + "\n    " + dimSt.Render(o.desc) + "\n")
	}
	dry := dimSt.Render("[ ] dry run (print every command, change nothing)")
	if m.dry {
		dry = warnSt.Render("[x] dry run (print every command, change nothing)")
	}
	b.WriteString("\n" + dry + "\n\n" + m.help.View(m.keys))
	block := b.String()
	return lipgloss.Place(m.w, m.h, lipgloss.Center, lipgloss.Center,
		lipgloss.NewStyle().Width(lipgloss.Width(block)).Render(block))
}
