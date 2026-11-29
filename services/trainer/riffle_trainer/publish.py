"""
publish.py - the run and the new version in MLflow.

Each finished job is one MLflow run (what it read, what it fitted, how the held-out rows scored) and one new
version of a registered model: `riffle-outcome-setup-g` for the global model, `riffle-outcome-<owner>-<repo>` for
a repo's own. The name matches what the scorer asks the registry for, so a version registered here is a version
the scorer can resolve.

No alias is set. Whether a version is good enough to serve is the registry's call: the gates and the promotion
rule decide what `@champion` points at. The trainer's job ends at "here is a version, with its numbers".

Settings:
  MLFLOW_TRACKING_URI     the registry
  MLFLOW_EXPERIMENT       default riffle-outcome
  RIFFLE_MODEL_TEMPLATE   per-repo model name; default riffle-outcome-{owner}-{repo}
  RIFFLE_GLOBAL_MODEL     default riffle-outcome-setup-g
  RIFFLE_WORK_DIR         where bundles are written before upload; default /var/lib/riffle/trainer
"""
from __future__ import annotations

import os
import re

GLOBAL_DESCRIPTION = ("Riffle at-open outcome model (setup G): seen_repos and new_repos bundles, trained by the "
                      "trainer service. The registry decides which version serves.")


def _env(name, default=None):
    v = os.environ.get(name)
    return v if v not in (None, "") else default


def model_name(repo: str, template: str) -> str:
    """facebook/react -> riffle-outcome-facebook-react, as the scorer resolves it."""
    owner, _, name = repo.partition("/")
    slug = lambda s: re.sub(r"[^A-Za-z0-9_.-]+", "-", s.strip()).strip("-").lower()  # noqa: E731
    return template.format(owner=slug(owner), repo=slug(name), slug=slug(repo.replace("/", "-")))


class Registry:
    """Logs a run and registers a version. `client` is replaced in tests."""

    def __init__(self, tracking_uri=None, experiment=None, template=None, global_model=None, work_dir=None,
                 client=None):
        self.tracking_uri = tracking_uri or _env("MLFLOW_TRACKING_URI")
        self.experiment = experiment or _env("MLFLOW_EXPERIMENT", "riffle-outcome")
        self.template = template or _env("RIFFLE_MODEL_TEMPLATE", "riffle-outcome-{owner}-{repo}")
        self.global_model = global_model or _env("RIFFLE_GLOBAL_MODEL", "riffle-outcome-setup-g")
        self.work_dir = work_dir or _env("RIFFLE_WORK_DIR", "/var/lib/riffle/trainer")
        self._client = client

    def mlflow(self):
        import mlflow

        if not self.tracking_uri:
            raise RuntimeError("MLFLOW_TRACKING_URI is not set")
        mlflow.set_tracking_uri(self.tracking_uri)
        mlflow.set_experiment(self.experiment)
        return mlflow

    def client(self):
        if self._client is None:
            from mlflow.tracking import MlflowClient

            self.mlflow()
            self._client = MlflowClient()
        return self._client

    def name_for(self, scope: str, repo: str | None, given: str | None) -> str:
        if given:
            return given
        return self.global_model if scope == "global" else model_name(repo or "", self.template)

    def register(self, folder, scope, repo, model_name, job, params, metrics) -> dict:
        """One run, then one version of the model the scorer will look for. No alias: the registry promotes."""
        mlflow = self.mlflow()
        name = self.name_for(scope, repo, model_name)
        with mlflow.start_run(run_name=f"{scope} {repo or ''} {params.get('rows_requested')} rows".strip()) as run:
            mlflow.log_params({k: str(v)[:250] for k, v in params.items() if v is not None})
            mlflow.log_metrics({k: float(v) for k, v in metrics.items() if v is not None})
            mlflow.set_tags({"trainer": "riffle-trainer", "job": job.id, "scope": scope, "repo": repo or "",
                             "promoted": "no: the registry decides"})
            mlflow.log_artifacts(folder, artifact_path="model")
            run_id, artifact_uri = run.info.run_id, run.info.artifact_uri
        client = self.client()
        try:
            client.create_registered_model(name, description=GLOBAL_DESCRIPTION if scope == "global" else
                                           f"Riffle at-open outcome model for {repo}, continued from the global "
                                           f"champion on that repo's own PRs.")
        except Exception:                                  # noqa: BLE001  already there
            pass
        keep = ("seen_repos_val_skill", "new_repos_val_skill", "seen_repos_val_brier", "new_repos_val_brier",
                "champion_on_the_same_rows_val_skill")
        tags = {k: f"{metrics[k]:.6f}" for k in keep if k in metrics}
        tags.update({"job": job.id, "scope": scope})
        version = client.create_model_version(name, source=f"{artifact_uri}/model", run_id=run_id, tags=tags)
        return {"model": name, "version": str(version.version), "run_id": run_id, "alias": None,
                "note": "registered without an alias; the registry decides what serves"}
