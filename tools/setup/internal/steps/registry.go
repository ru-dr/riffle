// Package steps holds every step of `riffle-setup cloud` and `riffle-setup local`, ported from setup.sh.
// Each step lives in its own file; this registry fixes their order (the order of infra/README.md).
package steps

import "github.com/ru-dr/riffle/tools/setup/internal/core"

// Cloud is the cloud install, in order.
func Cloud() []core.Step {
	return []core.Step{
		{ID: "preflight", Title: "Tools and sign-in", Run: Preflight},
		{ID: "project", Title: "GCP project and billing", Run: Project},
		{ID: "apis", Title: "Google Cloud APIs", Run: APIs},
		{ID: "state-bucket", Title: "Terraform state bucket", Run: StateBucket},
		{ID: "config", Title: "Terraform settings", Run: Config},
		{ID: "platform", Title: "Platform: Terraform", Estimate: "about 25 minutes", Run: Platform},
		{ID: "github-app", Title: "GitHub App", Run: GitHubApp},
		{ID: "secrets", Title: "Secret Manager values", Run: Secrets},
		{ID: "webhook", Title: "App webhook URL and secret", Run: Webhook},
		{ID: "repo-vars", Title: "GitHub repository variables", Run: RepoVars},
		{ID: "images", Title: "Service images", Estimate: "about 20 minutes", Run: Images},
		{ID: "manifests", Title: "Kubernetes manifests", Run: Manifests},
		{ID: "push", Title: "Push the manifests to your fork", Run: Push},
		{ID: "credentials", Title: "Cluster credentials", Run: Credentials},
		{ID: "argocd", Title: "Argo CD: Terraform", Estimate: "about 10 minutes", Run: ArgoCD},
		{ID: "first-model", Title: "First global model", Estimate: "about an hour, with a dataset", Run: FirstModel},
		{ID: "verify", Title: "Health check", Run: Verify},
	}
}

// Local is the local trial, in order.
func Local() []core.Step {
	return []core.Step{
		{ID: "local-tools", Title: "Tools", Run: LocalTools},
		{ID: "local-env", Title: ".env", Run: LocalEnv},
		{ID: "local-bootstrap", Title: "make bootstrap", Estimate: "several minutes", Run: LocalBootstrap},
		{ID: "local-up", Title: "make up", Run: LocalUp},
		{ID: "local-seed", Title: "make seed", Run: LocalSeed},
	}
}

// Questions are every answer `cloud` needs, grouped by section, asked before any step runs
// (fields whose key is already answered are skipped). Defined in questions.go.
