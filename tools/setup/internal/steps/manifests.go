package steps

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"regexp"

	"github.com/ru-dr/riffle/tools/setup/internal/core"
)

// Manifests writes infra/config.env (nothing secret) and fills infra/k8s from it with infra/configure.sh.
func Manifests(ctx context.Context, c *core.Ctx) error {
	addrs, err := deployAddrs(ctx, c)
	if err != nil {
		return err
	}
	registry, err := c.TFString(ctx, "platform", "image_registry")
	if err != nil {
		return err
	}
	if err := c.R.WriteFile("infra/config.env", configEnv(c.A, registry, addrs.AppBaseURL), 0o644); err != nil {
		return err
	}
	if err := c.R.Run(ctx, "infra/configure.sh"); err != nil {
		return err
	}
	if c.A.Get("DATASET_FILE") == "" {
		return nil
	}
	return unsuspendGlobalTraining(c)
}

const globalTrainingYAML = "infra/k8s/platform/training/global-training.yaml"

var suspendRE = regexp.MustCompile(`(?m)^  suspend: true(\r?)$`)

// unsuspendGlobalTraining turns on the weekly global training in the manifest (the push step commits it): it is
// suspended until a data release exists, and the first-model step uploads one. Already on is fine.
func unsuspendGlobalTraining(c *core.Ctx) error {
	c.UI.Command("set suspend: false in " + globalTrainingYAML + "   # weekly global training on")
	if c.DryRun {
		return nil
	}
	p := filepath.Join(c.Root, globalTrainingYAML)
	b, err := os.ReadFile(p)
	if err != nil {
		return err
	}
	if out := suspendRE.ReplaceAll(b, []byte("  suspend: false$1")); !bytes.Equal(out, b) {
		return os.WriteFile(p, out, 0o644)
	}
	return nil
}

// configEnv is infra/config.env exactly as setup.sh's step_manifests writes it.
func configEnv(a core.Answers, imageRegistry, appBaseURL string) string {
	llm := "false"
	if a.Get("LLM_ENABLED") == "yes" {
		llm = "true"
	}
	return "# Written by ./setup.sh. Values match envs/platform's terraform.tfvars. Nothing here is secret.\n" +
		"REPO_URL=" + repoURL(a) + "\n" +
		"GCP_PROJECT=" + a.Get("GCP_PROJECT") + "\n" +
		"GCP_REGION=" + a.Get("GCP_REGION") + "\n" +
		"ENVIRONMENT=" + a.Get("ENVIRONMENT") + "\n" +
		"IMAGE_REGISTRY=" + imageRegistry + "\n" +
		"IMAGE_TAG=" + a.Get("IMAGE_TAG") + "\n" +
		"GITHUB_APP_ID=" + a.Get("GITHUB_APP_ID") + "\n" +
		"GITHUB_APP_SLUG=" + a.Get("GITHUB_APP_SLUG") + "\n" +
		"GITHUB_CLIENT_ID=" + a.Get("GITHUB_CLIENT_ID") + "\n" +
		"APP_BASE_URL=" + appBaseURL + "\n" +
		"LLM_ENABLED=" + llm + "\n" +
		"LLM_PROVIDER=" + orDefault(a.Get("LLM_PROVIDER"), "anthropic") + "\n" +
		"LLM_MODEL=" + orDefault(a.Get("LLM_MODEL"), "claude-sonnet-5-5") + "\n" +
		"LLM_BASE_URL=" + a.Get("LLM_BASE_URL") + "\n" +
		"LLM_FALLBACK_MODELS=" + a.Get("LLM_FALLBACK_MODELS") + "\n"
}
