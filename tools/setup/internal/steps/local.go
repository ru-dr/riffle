package steps

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

var localTools = []toolCheck{
	{"git", "2.20", true, ""},
	{"make", "3.81", true, ""},
	{"python3", "3.9", true, ""},
	{"openssl", "", true, ""},
	{"go", "1.21", true, "intake; newer toolchains are fetched by go itself"},
	{"bun", "1.3", true, "the dashboard's dependencies"},
}

// composeOverride is "" when docker compose works, the podman compose command when only podman does, and
// ok=false when neither does.
func composeOverride(ctx context.Context, c *core.Ctx) (string, bool) {
	if core.Have("docker") {
		if _, err := c.R.Read(ctx, "docker", "compose", "version"); err == nil {
			return "", true
		}
	}
	if core.Have("podman") {
		if _, err := c.R.Read(ctx, "podman", "compose", "version"); err == nil {
			return "podman compose -f infra/docker/local/compose.yaml --env-file .env", true
		}
	}
	return "", false
}

// LocalTools checks the tools the local stack needs.
func LocalTools(ctx context.Context, c *core.Ctx) error {
	ok := checkTools(ctx, c, localTools)
	switch override, found := composeOverride(ctx, c); {
	case !found:
		c.UI.Warn(fmt.Sprintf("%-24s missing. Install: %s", "docker compose", installHint("docker")))
		ok = false
	case override != "":
		c.UI.OK("podman compose")
	default:
		ok = checkTools(ctx, c, []toolCheck{{"docker", "2.0", true, ""}}) && ok
	}
	checkTools(ctx, c, []toolCheck{{"uv", "", false, "fetches Python 3.12 for the virtualenvs"}})
	if !core.Have("uv") && !core.Have("python3.12") {
		c.UI.Warn("neither uv nor python3.12 found: make bootstrap uses python3, CI uses 3.12. Install uv: " + installHint("uv"))
	}
	return toolsVerdict(c, ok, "local")
}

func randHex(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// localEnvContent is .env.example with SESSION_KEY and WEBHOOK_SECRET replaced.
func localEnvContent(example, sessionKey, webhookSecret string) string {
	lines := strings.Split(example, "\n")
	for i, l := range lines {
		switch {
		case strings.HasPrefix(l, "SESSION_KEY="):
			lines[i] = "SESSION_KEY=" + sessionKey
		case strings.HasPrefix(l, "WEBHOOK_SECRET="):
			lines[i] = "WEBHOOK_SECRET=" + webhookSecret
		}
	}
	return strings.Join(lines, "\n")
}

// LocalEnv writes .env from .env.example with a random SESSION_KEY and WEBHOOK_SECRET, unless .env exists.
func LocalEnv(ctx context.Context, c *core.Ctx) error {
	if _, err := os.Stat(filepath.Join(c.Root, ".env")); err == nil {
		c.UI.OK(".env exists; kept as is")
		return nil
	}
	if c.DryRun {
		c.UI.Command("cp .env.example .env   # with a random SESSION_KEY and WEBHOOK_SECRET")
		return nil
	}
	example, err := os.ReadFile(filepath.Join(c.Root, ".env.example"))
	if err != nil {
		return err
	}
	key, err := randHex(32)
	if err != nil {
		return err
	}
	hook, err := randHex(20)
	if err != nil {
		return err
	}
	// Written directly (not via Runner.WriteFile) so the secrets are never shown; mode 0600.
	if err := os.WriteFile(filepath.Join(c.Root, ".env"), []byte(localEnvContent(string(example), key, hook)), 0o600); err != nil {
		return err
	}
	c.UI.OK("wrote .env from .env.example (random SESSION_KEY and WEBHOOK_SECRET)")
	return nil
}

func makeTarget(ctx context.Context, c *core.Ctx, title, target string) error {
	c.UI.Info(title)
	if override, _ := composeOverride(ctx, c); override != "" {
		return c.R.Run(ctx, "make", target, "COMPOSE="+override)
	}
	return c.R.Run(ctx, "make", target)
}

// LocalBootstrap runs make bootstrap.
func LocalBootstrap(ctx context.Context, c *core.Ctx) error {
	return makeTarget(ctx, c, "make bootstrap: virtualenvs, bun install, go mod download (several minutes)", "bootstrap")
}

// LocalUp runs make up.
func LocalUp(ctx context.Context, c *core.Ctx) error {
	return makeTarget(ctx, c, "make up: Postgres, Redis, Pub/Sub emulator, intake, scorer", "up")
}

// LocalSeed runs make seed.
func LocalSeed(ctx context.Context, c *core.Ctx) error {
	return makeTarget(ctx, c, "make seed: the fixture tenant", "seed")
}
