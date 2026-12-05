package steps

import (
	"context"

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
	return c.R.Run(ctx, "infra/configure.sh")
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
