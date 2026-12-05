package core

import (
	"os"
	"strings"
)

// State is the list of finished step IDs in .riffle/state.<mode>, one per line.
type State struct {
	path string
	done map[string]bool
}

func LoadState(path string) *State {
	s := &State{path: path, done: map[string]bool{}}
	b, _ := os.ReadFile(path)
	for _, l := range strings.Split(string(b), "\n") {
		if l = strings.TrimSpace(l); l != "" {
			s.done[l] = true
		}
	}
	return s
}

func (s *State) Done(id string) bool { return s.done[id] }

func (s *State) Mark(id string) error {
	s.done[id] = true
	f, err := os.OpenFile(s.path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.WriteString(id + "\n")
	return err
}

// Reset forgets this step and every later one (used by --from).
func (s *State) Reset(steps []Step, from string) error {
	drop := false
	keep := []string{}
	for _, st := range steps {
		if st.ID == from {
			drop = true
		}
		if drop {
			delete(s.done, st.ID)
		} else if s.done[st.ID] {
			keep = append(keep, st.ID)
		}
	}
	return os.WriteFile(s.path, []byte(strings.Join(keep, "\n")+"\n"), 0o600)
}
