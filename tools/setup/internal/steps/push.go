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
		commit := append(commitIdentity(ctx, c, repo), "commit", "-m", msg, "--", "infra/k8s")
		if err := c.R.Run(ctx, "git", commit...); err != nil {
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

// commitIdentity returns `-c user.name=… -c user.email=…` for the commit when git has no identity configured
// (a fresh machine: `git commit` then fails with exit 128), or nothing. The fallback is the GitHub account gh
// is signed in as, with its noreply address, else the fork's owner; nothing is written to the git config.
func commitIdentity(ctx context.Context, c *core.Ctx, repo string) []string {
	name, _ := c.R.Read(ctx, "git", "config", "user.name")
	email, _ := c.R.Read(ctx, "git", "config", "user.email")
	if name != "" && email != "" {
		return nil
	}
	owner, _, _ := strings.Cut(repo, "/")
	ghName, ghEmail := owner, owner+"@users.noreply.github.com"
	if !c.DryRun && ghReady(ctx, c) {
		if s, err := c.R.Read(ctx, "gh", "api", "user", "--jq", `"\(.id) \(.login) \(.name // "")"`); err == nil {
			if f := strings.SplitN(s, " ", 3); len(f) >= 2 && f[0] != "" && f[1] != "" {
				ghName, ghEmail = f[1], f[0]+"+"+f[1]+"@users.noreply.github.com"
				if len(f) == 3 && strings.TrimSpace(f[2]) != "" {
					ghName = strings.TrimSpace(f[2])
				}
			}
		}
	}
	if name == "" {
		name = ghName
	}
	if email == "" {
		email = ghEmail
	}
	c.UI.Warn(fmt.Sprintf("git has no user.name or user.email; this commit is by %s <%s> (set your own with git config --global user.name / user.email)", name, email))
	return []string{"-c", "user.name=" + name, "-c", "user.email=" + email}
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
