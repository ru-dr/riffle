variable "project_id" {
  description = "GCP project the cluster is in."
  type        = string
}

variable "region" {
  description = "Region of the cluster."
  type        = string
}

variable "cluster_name" {
  description = "The cluster envs/platform created (output cluster_name, riffle-<environment>)."
  type        = string
}

variable "git_repo_url" {
  description = "Git repository Argo CD deploys from (your fork, public or with repo credentials in Argo CD)."
  type        = string
}

variable "git_revision" {
  description = "Branch, tag or commit Argo CD follows."
  type        = string
  default     = "main"
}

variable "apps_path" {
  description = "Folder of Argo CD Applications for this environment (app of apps)."
  type        = string
  default     = "infra/k8s/apps"
}

variable "argocd_chart_version" {
  description = "argo-cd Helm chart version (argoproj.github.io/argo-helm)."
  type        = string
  default     = "10.20.0"
}

variable "argocd_apps_chart_version" {
  description = "argocd-apps Helm chart version, which creates the root Application."
  type        = string
  default     = "2.0.10"
}

variable "state_bucket" {
  description = "The bucket holding envs/platform's state, read for its outputs."
  type        = string
}

variable "platform_state_prefix" {
  description = "State prefix of envs/platform in state_bucket (its backend.hcl prefix)."
  type        = string
  default     = "envs/platform"
}
