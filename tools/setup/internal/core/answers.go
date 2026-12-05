package core

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Answers are the KEY='value' pairs of .riffle/setup.env (same format as setup.sh and
// infra/setup/answers.example.env). The file is parsed, never sourced.
type Answers map[string]string

func (a Answers) Get(k string) string { return a[k] }
func (a Answers) Set(k, v string)     { a[k] = v }
func (a Answers) Has(k string) bool   { v, ok := a[k]; return ok && v != "" }
func (a Answers) Yes(k string) bool {
	switch strings.ToLower(a[k]) {
	case "yes", "y", "true", "1":
		return true
	}
	return false
}

// LoadAnswers reads KEY='value' lines; comments and blank lines are skipped. A missing file is empty.
func LoadAnswers(path string) (Answers, error) {
	a := Answers{}
	f, err := os.Open(path)
	if os.IsNotExist(err) {
		return a, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	s := bufio.NewScanner(f)
	n := 0
	for s.Scan() {
		n++
		line := strings.TrimSpace(s.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			return nil, fmt.Errorf("%s:%d: expected KEY=value", path, n)
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if len(v) >= 2 && (v[0] == '\'' && v[len(v)-1] == '\'' || v[0] == '"' && v[len(v)-1] == '"') {
			v = v[1 : len(v)-1]
		}
		a[k] = v
	}
	return a, s.Err()
}

// Save writes the answers with mode 0600 (they may hold secrets), keys sorted.
func (a Answers) Save(path string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	keys := make([]string, 0, len(a))
	for k := range a {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	b.WriteString("# Written by riffle-setup. Holds secrets: keep it private.\n")
	for _, k := range keys {
		b.WriteString(k + "='" + strings.ReplaceAll(a[k], "'", "") + "'\n")
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(b.String()), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// SecretKeys are never shown in summaries.
var SecretKeys = map[string]bool{"GITHUB_CLIENT_SECRET": true, "LLM_API_KEY": true, "GITHUB_WEBHOOK_SECRET": true}
