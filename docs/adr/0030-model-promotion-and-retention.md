# 0030: Promote a model version only if it is not worse, and remove old versions

- **Date:** 2026-11-28
- **Status:** Accepted
- **Owners:** #2 Training, with #9 Inference (to confirm, see Open)

## Context

The trainer service registers every version without an alias and says "the registry decides" what `@champion` points at, but nothing decided: a trained version never served, or someone moved the alias by hand. `pipelines/training/outcome/register_model.py` compares a notebook run with the champion before moving the alias, keeps `@previous` and can roll back, but it does not see trainer versions. The scorer serves `riffle-outcome-<owner>-<repo>@champion` for a repo that has its own model, else `riffle-outcome-setup-g@champion`, and reloads within a minute when the alias moves. Nothing removes old versions, so the registry and the models bucket grow with every run.

## Decision

- **`pipelines/training/outcome/promote.py`, run daily** by the CronJob `promote-models` (`infra/k8s/platform/training/promote.yaml`, as the `retrain` account), decides for every registered model named `riffle-outcome-*`.
- **Promotion:**
  - The newest version with no alias and no `promotion` tag is the candidate. Older undecided versions are tagged `superseded`.
  - The candidate becomes `@champion` only if its validation skill is not worse than the version it replaces by more than `model_gates.MAX_SKILL_DROP` (0.005). The replaced version becomes `@previous`.
  - Otherwise it is tagged `promotion=rejected` with the reason, and `@champion` stays.
  - **A repo model** is compared on `seen_repos_val_skill` with the better of the repo's current champion and the global champion scored on the same held-out rows (`champion_on_the_same_rows_val_skill`, logged by the trainer). A repo model that cannot beat the global model is never served.
  - **A global model** is compared on `new_repos_val_skill` (trainer) or `by_repo_skill` (`register_model.py`). It waits until its version carries `gates=passed`, because the bias gates of `model_gates.py` run on the notebook's eval reports, which a trainer run does not write.
  - A version with no validation skill is rejected.
- **Retention:** keep `@champion`, `@previous` and the newest 5 versions of each model (`RIFFLE_KEEP_VERSIONS`). Delete other versions older than 90 days (`RIFFLE_MAX_VERSION_AGE_DAYS`) and mark their runs deleted.
- **Rollback:** `promote.py --rollback <model> --apply` moves `@champion` back to `@previous`, and `@previous` to the version that one replaced when it is still there.
- **Every decision is recorded on the version** as tags (`promotion`, `promoted_at`, `replaces`, `compared_with`, `reason`). Every score records the exact model that made it (`score_results.model_version`, `<model>/<version>/<bundle>`).
- The weekly training CronJob registers its run with `register_model.py` (the image now has `mlflow-skinny`). A weaker run is not registered, and that never fails the job.
- **`promote.py` is the only thing that moves `@champion` and `@previous`**, for the global model as for repo models. `register_model.py` registers a version with `gates=passed` on it and never sets an alias, and it has no rollback of its own: two writers of one alias could undo each other's decisions (a rollback reversed by the next promotion, or a version promotion rejected pushed live by hand). A new global version therefore serves after the next daily run, or at once with `promote.py --apply`.

## Options not taken

| Option | Why not |
| --- | --- |
| The trainer promotes its own versions | A trainer that promotes its own work has nothing to fail against (`services/trainer/README.md`) |
| Promote every new version, roll back by hand | A weaker model would serve until someone noticed |
| Keep every version | The registry and the models bucket grow without bound |
| Delete versions by count only | A burst of runs would delete a version that served days ago |

## Consequences

- New: `promote.py`, its tests (`pipelines/training/tests/test_promote.py`) and the CronJob. The training image gains `mlflow-skinny`, and the weekly CronJob gains a register step.
- Deleted versions' files stay in the models bucket until `mlflow gc` runs on the server; that step is not automated.
- Validation skill compares numbers measured on different held-out rows for the global model; the repo comparison uses the same rows.
- Invariants: one pinned `model_version` per request is unchanged (the scorer swaps whole versions); a weaker model never replaces a better one.

## Revisit if

- Live accuracy from mature outcomes (ADR 0024's score log joined with labels) is available: promotion and rollback should then also use it.
- The bias gates can run on a trainer version, so global versions need not wait for a person.

## Open

- Owners: a proposal; confirm them.
- Who runs `model_gates.py` for a trainer's global version and sets `gates=passed`.
- Whether to run `mlflow gc` on a schedule, and how long deleted files are kept.
- Automatic rollback when live accuracy drops: it needs the outcome labeller.
