package steps

import (
	"context"
	"fmt"
	"strings"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// Push commits infra/k8s and pushes it to the fork's ARGO_REVISION branch, which Argo CD deploys from.
func Push(ctx context.Context, c *core.Ctx) error {
	repo, rev := c.A.Get("GITHUB_REPO"), c.A.Get("ARGO_REVISION")
	remote := findRemote(ctx, c.R, repo)
	if remote == "" {
		if !c.DryRun {
			return fmt.Errorf("no git remote points at github.com/%s; add one: git remote add fork https://github.com/%s.git", repo, repo)
		}
		remote = "origin"
		c.UI.Warn("(dry run) no remote points at " + repo + "; showing origin")
	}
	branch, _ := c.R.Read(ctx, "git", "rev-parse", "--abbrev-ref", "HEAD")
	changes, err := c.R.Read(ctx, "git", "status", "--porcelain", "--", "infra/k8s")
	if err != nil && !c.DryRun {
		return err
	}
	if changes != "" || c.DryRun {
		if !c.DryRun {
			if stat, err := c.R.Read(ctx, "git", "diff", "--stat", "--", "infra/k8s"); err == nil && stat != "" {
				lines := strings.Split(stat, "\n")
				c.UI.Info(strings.TrimSpace(lines[len(lines)-1]))
			}
		}
		if branch != rev {
			c.UI.Warn(fmt.Sprintf("you are on branch %s; it will be pushed to %s on %s", branch, rev, remote))
		}
		ok, err := c.UI.Confirm(fmt.Sprintf("Commit infra/k8s and push it to %s (%s) branch %s? Argo CD deploys from there.", remote, repo, rev))
		if err != nil {
			return err
		}
		if !ok {
			return fmt.Errorf("stopped; commit and push infra/k8s yourself, then run ./setup.sh cloud --from credentials")
		}
		msg := fmt.Sprintf("infra: configure Riffle for %s (%s)", c.A.Get("GCP_PROJECT"), c.A.Get("ENVIRONMENT"))
		if err := c.R.Run(ctx, "git", "commit", "-m", msg, "--", "infra/k8s"); err != nil {
			return err
		}
	}
	if err := c.R.Run(ctx, "git", "push", remote, "HEAD:refs/heads/"+rev); err != nil {
		return err
	}
	if c.DryRun || !core.Have("gh") {
		return nil
	}
	if _, err := c.R.Read(ctx, "gh", "auth", "status"); err != nil {
		return nil
	}
	vis, err := c.R.Read(ctx, "gh", "repo", "view", repo, "--json", "visibility", "--jq", ".visibility")
	if err == nil && vis != "" && vis != "PUBLIC" {
		c.UI.Warn(repo + " is " + vis + ": Argo CD needs read access. After the Argo CD step, add a token as a repository secret:")
		c.UI.Info("    kubectl -n argocd create secret generic riffle-repo --from-literal=type=git \\")
		c.UI.Info("      --from-literal=url=" + repoURL(c.A) + " --from-literal=username=git --from-literal=password=<read-only token>")
		c.UI.Info("    kubectl -n argocd label secret riffle-repo argocd.argoproj.io/secret-type=repository")
	}
	return nil
}

// findRemote returns the git remote whose URL points at github.com/<repo>, or "".
func findRemote(ctx context.Context, r *core.Runner, repo string) string {
	out, err := r.Read(ctx, "git", "remote")
	if err != nil {
		return ""
	}
	for _, name := range strings.Fields(out) {
		u, err := r.Read(ctx, "git", "remote", "get-url", name)
		if err == nil && remoteMatches(u, repo) {
			return name
		}
	}
	return ""
}

// remoteMatches mirrors setup.sh's find_remote patterns: *github.com[:/]REPO, with optional .git or /.
func remoteMatches(url, repo string) bool {
	if repo == "" {
		return false
	}
	for _, suffix := range []string{repo, repo + ".git", repo + "/"} {
		if strings.HasSuffix(url, "github.com:"+suffix) || strings.HasSuffix(url, "github.com/"+suffix) {
			return true
		}
	}
	return false
}
