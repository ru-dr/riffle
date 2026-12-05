package steps

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"runtime"
	"strconv"
	"strings"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// installHint says how to install a tool on this OS (setup.sh's hint).
func installHint(tool string) string {
	mac := runtime.GOOS == "darwin"
	pick := func(m, other string) string {
		if mac {
			return m
		}
		return other
	}
	switch tool {
	case "git":
		return pick("xcode-select --install", "your package manager: apt install git / dnf install git")
	case "gcloud":
		return pick("brew install --cask google-cloud-sdk", "https://cloud.google.com/sdk/docs/install")
	case "gke-gcloud-auth-plugin":
		return "gcloud components install gke-gcloud-auth-plugin (or the google-cloud-cli-gke-gcloud-auth-plugin package)"
	case "terraform":
		return pick("brew install hashicorp/tap/terraform", "https://developer.hashicorp.com/terraform/install")
	case "kubectl":
		return pick("brew install kubectl", "gcloud components install kubectl, or https://kubernetes.io/docs/tasks/tools/")
	case "gh":
		return pick("brew install gh", "https://cli.github.com")
	case "python3":
		return pick("brew install python@3.12", "your package manager: apt install python3 / dnf install python3")
	case "openssl":
		return pick("brew install openssl", "your package manager: apt install openssl")
	case "make":
		return pick("xcode-select --install", "your package manager: apt install make")
	case "docker":
		return "Docker with Compose v2: https://docs.docker.com/engine/install/ (or Podman with podman compose)"
	case "go":
		return pick("brew install go", "https://go.dev/dl/")
	case "bun":
		return "curl -fsSL https://bun.sh/install | bash"
	case "curl":
		return "your package manager"
	case "uv":
		return "curl -LsSf https://astral.sh/uv/install.sh | sh"
	}
	return ""
}

var versionRe = regexp.MustCompile(`[0-9]+\.[0-9]+(\.[0-9]+)?`)

// parseVersion returns the first x.y[.z] in a tool's version output.
func parseVersion(out string) string { return versionRe.FindString(out) }

// versionGE reports have >= need, comparing up to three numeric parts.
func versionGE(have, need string) bool {
	h, n := strings.Split(have, "."), strings.Split(need, ".")
	for i := 0; i < 3; i++ {
		hv, nv := 0, 0
		if i < len(h) {
			hv, _ = strconv.Atoi(h[i])
		}
		if i < len(n) {
			nv, _ = strconv.Atoi(n[i])
		}
		if hv != nv {
			return hv > nv
		}
	}
	return true
}

// toolVersion runs the tool's version command (read-only) and returns its version, or "".
func toolVersion(ctx context.Context, c *core.Ctx, tool string) string {
	var args []string
	switch tool {
	case "gcloud", "terraform", "go":
		args = []string{"version"}
	case "kubectl":
		args = []string{"version", "--client"}
	case "openssl":
		args = []string{"version"}
	case "docker":
		args = []string{"compose", "version"}
	default:
		args = []string{"--version"}
	}
	out, err := c.R.Read(ctx, tool, args...)
	if err != nil && out == "" {
		return ""
	}
	return parseVersion(out2line(out))
}

// toolCheck is one `need` line: a tool, its minimum version ("" for any), and whether it is required.
type toolCheck struct {
	Tool, Min string
	Required  bool
	Why       string
}

// checkTools reports each tool; it returns false when a required tool is missing or too old.
func checkTools(ctx context.Context, c *core.Ctx, tools []toolCheck) bool {
	ok := true
	for _, t := range tools {
		if !core.Have(t.Tool) {
			why := ""
			if t.Why != "" {
				why = ": " + t.Why
			}
			if t.Required {
				c.UI.Warn(fmt.Sprintf("%-24s missing. Install: %s", t.Tool, installHint(t.Tool)))
				ok = false
			} else {
				c.UI.Warn(fmt.Sprintf("%s not found (optional%s). Install: %s", t.Tool, why, installHint(t.Tool)))
			}
			continue
		}
		v := toolVersion(ctx, c, t.Tool)
		if t.Min != "" && v != "" && !versionGE(v, t.Min) {
			c.UI.Warn(fmt.Sprintf("%-24s needs >= %s. Upgrade: %s", t.Tool+" "+v, t.Min, installHint(t.Tool)))
			if t.Required {
				ok = false
			}
			continue
		}
		if v == "" {
			v = "found"
		}
		c.UI.OK(fmt.Sprintf("%-24s %s", t.Tool, v))
	}
	return ok
}

// toolsVerdict is setup.sh's tools_verdict: missing tools stop the run, except in dry run.
func toolsVerdict(c *core.Ctx, ok bool, mode string) error {
	if ok {
		return nil
	}
	if c.DryRun {
		c.UI.Warn("missing tools (dry run continues)")
		return nil
	}
	return fmt.Errorf("install the missing tools above, then run riffle-setup %s again", mode)
}

var cloudTools = []toolCheck{
	{"git", "2.20", true, ""},
	{"gcloud", "", true, ""},
	{"gke-gcloud-auth-plugin", "", true, "kubectl sign-in to GKE"},
	{"terraform", "1.9", true, ""},
	{"kubectl", "1.28", true, ""},
	{"python3", "3.9", true, ""},
	{"openssl", "", true, "signs the GitHub App token"},
	{"gh", "2.40", false, "sets repository variables and runs the images workflow for you"},
	{"curl", "", false, "the final health check"},
}

func firstLine(s string) string { return out2line(s) }

// Preflight checks the tools, gcloud's sign-in and application-default credentials, and gh's sign-in.
func Preflight(ctx context.Context, c *core.Ctx) error {
	ok := checkTools(ctx, c, cloudTools)
	c.UI.Info("helm is not needed: Terraform installs Argo CD with its Helm provider.")
	if err := toolsVerdict(c, ok, "cloud"); err != nil {
		return err
	}
	if !core.Have("gcloud") {
		return nil
	}
	listArgs := []string{"auth", "list", "--filter=status:ACTIVE", "--format=value(account)"}
	if c.DryRun {
		c.UI.Command("gcloud auth list --filter=status:ACTIVE --format='value(account)'")
		c.UI.Command("gcloud auth application-default print-access-token")
	} else {
		acct, _ := c.R.Read(ctx, "gcloud", listArgs...)
		acct = firstLine(acct)
		if acct == "" {
			yes, err := c.UI.Confirm("gcloud is not signed in. Run 'gcloud auth login' now?")
			if err != nil {
				return err
			}
			if !yes {
				return errors.New("sign in with: gcloud auth login")
			}
			if err := c.R.Run(ctx, "gcloud", "auth", "login"); err != nil {
				return err
			}
			acct, _ = c.R.Read(ctx, "gcloud", listArgs...)
			acct = firstLine(acct)
		}
		c.UI.OK("gcloud account: " + acct)
		if _, err := c.R.Read(ctx, "gcloud", "auth", "application-default", "print-access-token"); err != nil {
			yes, err := c.UI.Confirm("Terraform needs application-default credentials. Run 'gcloud auth application-default login' now?")
			if err != nil {
				return err
			}
			if !yes {
				return errors.New("run: gcloud auth application-default login")
			}
			if err := c.R.Run(ctx, "gcloud", "auth", "application-default", "login"); err != nil {
				return err
			}
		}
		c.UI.OK("application-default credentials (used by Terraform)")
	}
	if core.Have("gh") {
		if _, err := c.R.Read(ctx, "gh", "auth", "status"); err == nil {
			c.UI.OK("gh signed in")
		} else if !c.DryRun {
			// gh auth login is interactive (it asks questions on the terminal), so it is not run from here.
			c.UI.Warn("gh is not signed in: run 'gh auth login' to let setup set repository variables and run the images workflow")
		}
	}
	return nil
}
