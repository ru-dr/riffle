package steps

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
	"github.com/ru-dr/riffle/tools/setup/internal/ghapp"
)

// appKeys are the answers github-app.env holds.
var appKeys = []string{"GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY_FILE", "GITHUB_APP_HTML_URL"}

// GitHubApp creates the App from a manifest in the browser, or takes an existing one (manual mode), and keeps
// its credentials in .riffle/github-app.env and .riffle/github-app.pem (both 0600).
func GitHubApp(ctx context.Context, c *core.Ctx) error {
	addrs, err := deployAddrs(ctx, c)
	if err != nil {
		return err
	}
	base := addrs.Base
	envf := filepath.Join(c.Dir, "github-app.env")
	if c.A.Get("GITHUB_APP_MODE") == "manual" {
		if err := githubAppManual(ctx, c, base); err != nil {
			return err
		}
		return storeAnswers(c)
	}
	if !c.DryRun {
		if st, err := os.Stat(envf); err == nil && st.Size() > 0 {
			if err := loadAppEnv(c, envf); err != nil {
				return err
			}
			c.UI.OK("using the App created earlier: " + c.A.Get("GITHUB_APP_SLUG"))
			return storeAnswers(c)
		}
	}
	owner := c.A.Get("GITHUB_APP_OWNER")
	c.UI.Info("Your browser opens GitHub with the App's settings filled in; check them and confirm.")
	ownerText := owner
	if ownerText == "" {
		ownerText = "your personal account"
	}
	c.UI.Info("Owner: " + ownerText + ". Webhook: " + base + "/webhook")
	port := 8765
	if p := c.A.Get("MANIFEST_PORT"); p != "" {
		if port, err = strconv.Atoi(p); err != nil {
			return fmt.Errorf("MANIFEST_PORT %q: %w", p, err)
		}
	}
	if c.DryRun {
		c.UI.Command(fmt.Sprintf("create the GitHub App %q from a manifest (base URL %s, owner %s, callback port %d)",
			c.A.Get("GITHUB_APP_NAME"), base, ownerText, port))
		c.UI.Command("write .riffle/github-app.env and .riffle/github-app.pem (0600)")
		for k, v := range map[string]string{"GITHUB_APP_ID": "<app id>", "GITHUB_APP_SLUG": "<app slug>", "GITHUB_CLIENT_ID": "<client id>"} {
			if !c.A.Has(k) {
				c.A.Set(k, v) // placeholders so later dry-run steps read naturally; never saved in dry run
			}
		}
		return nil
	}
	cr, err := ghapp.Create(ctx, ghapp.CreateOptions{
		Name: c.A.Get("GITHUB_APP_NAME"), BaseURL: base, Owner: owner, Port: port,
		OutDir: c.Dir, OpenBrowser: openURL, Log: c.UI.Log(),
	})
	if err != nil {
		return fmt.Errorf("creating the GitHub App failed; run ./setup.sh cloud to try again: %w", err)
	}
	// ghapp.Create wrote github-app.env and .pem (0600); the env file also holds the App's HTML URL.
	if err := loadAppEnv(c, envf); err != nil {
		return err
	}
	c.UI.OK(fmt.Sprintf("GitHub App %s (id %s) created; credentials in .riffle/github-app.env and .pem (0600)", cr.Slug, cr.ID))
	return storeAnswers(c)
}

// githubAppManual shows the settings an existing App needs, waits for them, and stores its credentials.
func githubAppManual(ctx context.Context, c *core.Ctx, base string) error {
	for _, l := range manualAppSettings(base) {
		c.UI.Info(l)
	}
	ok, err := c.UI.Confirm("Are the App's Homepage, Callback and Setup URLs set as above?")
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("stopped; set the App's URLs, then run ./setup.sh cloud again")
	}
	for _, k := range []string{"GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY_FILE"} {
		if !c.A.Has(k) {
			return fmt.Errorf("answer %s is missing (manual GitHub App)", k)
		}
	}
	src := c.A.Get("GITHUB_APP_PRIVATE_KEY_FILE")
	dst := filepath.Join(c.Dir, "github-app.pem")
	if c.DryRun {
		c.UI.Command("copy " + src + " to .riffle/github-app.pem (0600)")
		c.UI.Command("write .riffle/github-app.env (0600)")
		return nil
	}
	if abs, err := filepath.Abs(src); err == nil {
		src = abs
	}
	if src != dst {
		pem, err := os.ReadFile(src)
		if err != nil {
			return fmt.Errorf("reading the App's private key: %w", err)
		}
		if !strings.Contains(string(pem), "PRIVATE KEY") {
			return fmt.Errorf("%s is not a PEM private key", src)
		}
		if err := writePrivate(dst, pem); err != nil {
			return err
		}
	}
	c.A.Set("GITHUB_APP_PRIVATE_KEY_FILE", dst)
	if err := writeAppEnv(c, filepath.Join(c.Dir, "github-app.env")); err != nil {
		return err
	}
	c.UI.OK("GitHub App " + c.A.Get("GITHUB_APP_SLUG") + ": credentials in .riffle/github-app.env and .pem (0600)")
	return nil
}

// loadAppEnv copies the App's credentials from github-app.env into the answers.
func loadAppEnv(c *core.Ctx, envf string) error {
	prev, err := core.LoadAnswers(envf)
	if err != nil {
		return err
	}
	for _, k := range appKeys {
		if v := prev.Get(k); v != "" {
			c.A.Set(k, v)
		}
	}
	return nil
}

// manualAppSettings is setup.sh's print_manual_app_settings.
func manualAppSettings(base string) []string {
	return []string{
		"Create the App at https://github.com/settings/apps/new (or your organisation's Settings > Developer settings)",
		"Homepage URL        " + base + "/app",
		"Callback URL        " + base + "/app/auth/callback      (keep 'Expire user authorization tokens' on)",
		"Setup URL           " + base + "/app/setup              ('Redirect on update' on)",
		"Webhook             active; URL and secret are set by this setup (enter any URL for now)",
		"Repository perms    Checks: read and write; Pull requests, Contents, Commit statuses, Metadata: read",
		"Organisation perms  Members: read",
		"Events              Pull request, Push, Check suite (installation events are always sent)",
		"Where installable   Only on this account",
		"Then generate a private key (.pem) and a client secret on the App's page.",
	}
}

// writeAppEnv writes github-app.env (0600) in the KEY='value' format of github_app.py.
func writeAppEnv(c *core.Ctx, path string) error {
	var b strings.Builder
	for _, k := range appKeys {
		if v := c.A.Get(k); v != "" {
			if strings.ContainsAny(v, "'\n") {
				return fmt.Errorf("%s contains a quote or a newline", k)
			}
			b.WriteString(k + "='" + v + "'\n")
		}
	}
	return writePrivate(path, []byte(b.String()))
}

// writePrivate writes a file that holds a secret with mode 0600 (also when it already existed).
func writePrivate(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Chmod(path, 0o600)
}

// openURL opens a URL in the default browser.
func openURL(url string) error {
	name := "xdg-open"
	if runtime.GOOS == "darwin" {
		name = "open"
	}
	return exec.Command(name, url).Start()
}
