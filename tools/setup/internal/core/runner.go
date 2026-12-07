package core

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// Runner runs external commands (gcloud, terraform, kubectl, gh, git, infra/configure.sh).
type Runner struct {
	Root   string
	DryRun bool
	UI     UI
	Env    []string // extra KEY=value
}

func quote(args []string) string {
	q := make([]string, len(args))
	for i, a := range args {
		if a == "" || strings.ContainsAny(a, " \t'\"$()<>|&;*?[]{}\\") {
			q[i] = "'" + strings.ReplaceAll(a, "'", `'\''`) + "'"
		} else {
			q[i] = a
		}
	}
	return strings.Join(q, " ")
}

func (r *Runner) cmd(ctx context.Context, name string, args ...string) *exec.Cmd {
	c := exec.CommandContext(ctx, name, args...)
	c.Dir = r.Root
	c.Env = append(os.Environ(), r.Env...)
	return c
}

// Run runs a command that changes something. In dry run it only shows it. Output goes to the step log.
func (r *Runner) Run(ctx context.Context, name string, args ...string) error {
	r.UI.Command(quote(append([]string{name}, args...)))
	if r.DryRun {
		return nil
	}
	c := r.cmd(ctx, name, args...)
	w := r.UI.Log()
	c.Stdout, c.Stderr = w, w
	if err := c.Run(); err != nil {
		return fmt.Errorf("%s: %w", quote(append([]string{name}, args...)), err)
	}
	return nil
}

// RunTee is Run that also returns the command's output (stdout and stderr), so a step can tell why it failed.
func (r *Runner) RunTee(ctx context.Context, name string, args ...string) (string, error) {
	r.UI.Command(quote(append([]string{name}, args...)))
	if r.DryRun {
		return "", nil
	}
	c := r.cmd(ctx, name, args...)
	var buf bytes.Buffer
	w := io.MultiWriter(r.UI.Log(), &buf)
	c.Stdout, c.Stderr = w, w
	if err := c.Run(); err != nil {
		return buf.String(), fmt.Errorf("%s: %w", quote(append([]string{name}, args...)), err)
	}
	return buf.String(), nil
}

// RunStdin is Run with stdin (e.g. a secret piped to `gcloud secrets versions add --data-file=-`).
// The secret never appears in the shown command.
func (r *Runner) RunStdin(ctx context.Context, stdin io.Reader, name string, args ...string) error {
	r.UI.Command(quote(append([]string{name}, args...)) + "  < (hidden)")
	if r.DryRun {
		return nil
	}
	c := r.cmd(ctx, name, args...)
	c.Stdin = stdin
	w := r.UI.Log()
	c.Stdout, c.Stderr = w, w
	return c.Run()
}

// Read runs a read-only command (it runs in dry run too) and returns trimmed stdout.
func (r *Runner) Read(ctx context.Context, name string, args ...string) (string, error) {
	c := r.cmd(ctx, name, args...)
	var out, errb bytes.Buffer
	c.Stdout, c.Stderr = &out, &errb
	if err := c.Run(); err != nil {
		return "", fmt.Errorf("%s: %w: %s", quote(append([]string{name}, args...)), err, strings.TrimSpace(errb.String()))
	}
	return strings.TrimSpace(out.String()), nil
}

// Have reports whether a program is on PATH.
func Have(name string) bool { _, err := exec.LookPath(name); return err == nil }

// WriteFile writes a generated file (tfvars, backend.hcl, config.env). In dry run it shows the content.
func (r *Runner) WriteFile(rel string, content string, mode os.FileMode) error {
	r.UI.Command("write " + rel)
	if r.DryRun {
		for _, l := range strings.Split(strings.TrimRight(content, "\n"), "\n") {
			fmt.Fprintln(r.UI.Log(), "    "+l)
		}
		return nil
	}
	p := filepath.Join(r.Root, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	return os.WriteFile(p, []byte(content), mode)
}

// TFOutputs returns `terraform output -json` of a root ("platform" or "bootstrap"), cached in c.TF.
// In dry run, or before the root is applied, it returns placeholders: Placeholder(name).
func (c *Ctx) TFOutputs(ctx context.Context, root string) (map[string]any, error) {
	if m, ok := c.TF[root]; ok {
		return m, nil
	}
	if c.DryRun {
		return map[string]any{}, nil
	}
	s, err := c.R.Read(ctx, "terraform", "-chdir=infra/terraform/envs/"+root, "output", "-json")
	if err != nil {
		return nil, err
	}
	raw := map[string]struct{ Value any }{}
	if err := json.Unmarshal([]byte(s), &raw); err != nil {
		return nil, err
	}
	m := map[string]any{}
	for k, v := range raw {
		m[k] = v.Value
	}
	if c.TF == nil {
		c.TF = map[string]map[string]any{}
	}
	c.TF[root] = m
	return m, nil
}

// TFString returns one string output by dotted path ("github_actions.ci_images_service_account");
// in dry run or when missing it returns "<path>" so dry runs read naturally.
func (c *Ctx) TFString(ctx context.Context, root, path string) (string, error) {
	m, err := c.TFOutputs(ctx, root)
	if err != nil {
		return "", err
	}
	var cur any = m
	for _, p := range strings.Split(path, ".") {
		mm, ok := cur.(map[string]any)
		if !ok {
			cur = nil
			break
		}
		cur = mm[p]
	}
	if s, ok := cur.(string); ok && s != "" {
		return s, nil
	}
	if c.DryRun {
		return "<" + path + ">", nil
	}
	return "", fmt.Errorf("terraform output %s (%s) is empty", path, root)
}
