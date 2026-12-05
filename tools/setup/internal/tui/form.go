package tui

import (
	"errors"

	"github.com/charmbracelet/bubbles/key"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/huh"
	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

func formKeys() *huh.KeyMap {
	km := huh.NewDefaultKeyMap()
	back := key.NewBinding(key.WithKeys("shift+tab", "esc"), key.WithHelp("esc", "back"))
	km.Input.Prev = back
	km.Select.Prev = back
	km.Confirm.Prev = back
	km.Note.Prev = back
	km.Text.Prev = back
	km.MultiSelect.Prev = back
	km.Quit = key.NewBinding(key.WithKeys("ctrl+c"))
	return km
}

// live is the answers with the form's current values on top, for When and Default.
func (m *model) live() core.Answers {
	a := core.Answers{}
	for k, v := range m.app.A {
		a[k] = v
	}
	for k, p := range m.formVals {
		a[k] = *p
	}
	return a
}

func defaultOf(f core.Field, a core.Answers) string {
	if f.Default != nil {
		return f.Default(a)
	}
	return ""
}

// validator: empty is fine when the field is optional or has a default (filled in on completion).
func (m *model) validator(f core.Field) func(string) error {
	return func(v string) error {
		if v == "" {
			if f.Optional || defaultOf(f, m.live()) != "" {
				return nil
			}
			return errors.New("required")
		}
		if f.Validate != nil {
			return f.Validate(v)
		}
		return nil
	}
}

// startForm builds one Huh group per field (so When can hide each), with the saved answer as the value and the
// default as the placeholder.
func (m *model) startForm(msg askMsg) {
	m.ask, m.section = &msg, msg.section
	m.formVals = map[string]*string{}
	var groups []*huh.Group
	for _, f := range msg.fields {
		f := f
		v := m.app.A.Get(f.Key)
		if v == "" && (f.Kind == core.Choice || f.Kind == core.YesNo) {
			v = defaultOf(f, m.live())
		}
		m.formVals[f.Key] = &v
		var field huh.Field
		switch f.Kind {
		case core.Choice, core.YesNo:
			opts := f.Options
			if f.Kind == core.YesNo {
				opts = []string{"yes", "no"}
			}
			if v == "" && len(opts) > 0 {
				v = opts[0]
			}
			field = huh.NewSelect[string]().Key(f.Key).Title(f.Title).Description(f.Help).
				Options(huh.NewOptions(opts...)...).Value(&v)
		default:
			in := huh.NewInput().Key(f.Key).Title(f.Title).Description(f.Help).Value(&v).Validate(m.validator(f)).
				PlaceholderFunc(func() string { return defaultOf(f, m.live()) }, &m.formVals)
			if f.Kind == core.Secret {
				in = in.EchoMode(huh.EchoModePassword)
				if v != "" {
					in = in.Description("saved; leave as is to keep it")
				}
			}
			field = in
		}
		g := huh.NewGroup(field)
		if f.When != nil {
			g = g.WithHideFunc(func() bool { return !f.When(m.live()) })
		}
		groups = append(groups, g)
	}
	m.form = huh.NewForm(groups...).WithKeyMap(formKeys()).WithTheme(huh.ThemeCharm()).
		WithShowHelp(false).WithWidth(m.rightWidth()).WithHeight(max(5, m.bodyHeight()-3))
}

func (m *model) updateForm(msg tea.Msg) tea.Cmd {
	fm, cmd := m.form.Update(msg)
	if f, ok := fm.(*huh.Form); ok {
		m.form = f
	}
	switch m.form.State {
	case huh.StateCompleted:
		live := m.live()
		for _, f := range m.ask.fields {
			if f.When != nil && !f.When(live) {
				continue
			}
			v := *m.formVals[f.Key]
			if v == "" {
				v = defaultOf(f, live) // later defaults may depend on this one (the bucket on the project)
				*m.formVals[f.Key] = v
				live[f.Key] = v
			}
			m.app.A.Set(f.Key, v)
			shown := v
			if f.Kind == core.Secret && v != "" {
				shown = "(set, hidden)"
			}
			if shown != "" {
				m.add(kInfo, f.Title+": "+shown)
			}
		}
		m.refresh()
		reply := m.ask.reply
		m.form, m.ask, m.formVals = nil, nil, nil
		reply <- nil
		return nil
	case huh.StateAborted:
		return m.interrupt()
	}
	return cmd
}
