Riffle has no numbered releases. An installation runs one commit of your
fork: every service image is built from that commit and tagged
`sha-<12 characters of the commit>`, and Argo CD deploys the manifests on the
`main` branch of your fork. Upgrading means moving both to a newer commit.

## The short version

1. Bring the new commits into your fork's `main` (merge or rebase from
   upstream; keep your configured `infra/k8s` changes).
2. Build the images at that commit: `./setup.sh cloud --from images`, or
   Actions > images > Run workflow on `main`. The run's summary gives the
   tag.
3. Deploy the tag. The setup writes `IMAGE_TAG` into `infra/config.env`, runs
   `infra/configure.sh` and pushes. By hand: set `IMAGE_TAG`, run
   `infra/configure.sh`, commit and push.
4. Argo CD syncs: database migrations first, then the services roll.

The steps are the README's "Upgrades" section and `infra/README.md`
("Configure the manifests").

## Images and tags

The `images` workflow (`.github/workflows/images.yml`) builds ten images at
one commit: `intake`, `scorer`, `explainer`, `scorelog-writer`, `app-github`,
`pr-miner`, `outcome-labeler`, `outcome-trainer`, `outcome-training` and
`app`. Every image gets the same tag, so the services, the contracts bundled
into them and the training code always come from the same commit. Run it by
hand so that no image is left at an older commit.

| Fact | Where |
| --- | --- |
| Tags are `sha-<12 characters>`; there is no `latest` | `images.yml` |
| Pushes on `main` and `dev` push images; pull requests only build | `images.yml` |
| Tags are immutable in Artifact Registry: a tag is never overwritten. A run for a commit whose image is already there keeps it and skips the build | `infra/terraform/modules/artifact-registry`, `images.yml` |
| `configure.sh` rewrites every image tag of `IMAGE_REGISTRY` on each run | `infra/configure.sh` |
| `infra/configure.sh --check` lists placeholders still unset | `infra/README.md` |

Other placeholders (`__REPO_URL__`, `__GCP_PROJECT__` and so on) are filled
once. `APP_BASE_URL` is one of them: if you change it later, restore the files
that hold it with `git checkout` before re-running `configure.sh`.

Going back to an earlier build is the same move with the earlier tag. The
database is not rolled back with it (see below).

## What Argo CD does on a sync

Argo CD follows `main` of your fork (`targetRevision: main` in
`infra/k8s/apps`; the setup can point it at `dev` instead). The apps are ordered by sync wave, and Argo CD is set up to
wait for each child Application to be healthy before the next wave
(`infra/terraform/envs/bootstrap/values/argocd.yaml`):

| Wave | What |
| --- | --- |
| -3 to -1 | Cluster policies, identity, External Secrets, KEDA, Kueue, Argo Workflows, secrets, training queues |
| 1 | `db-migrate` |
| 2 and 3 | Loki, Tempo, MLflow, training, the tenant workflow; then Alloy, Grafana, dashboards |
| 4 | The services: intake, scorer, scorelog-writer, trainer, pr-miner, app (dashboard, GitHub, installations), outcome-labeler, explainer, backfill |
| 5 | The Gateway, last so its routes do not block the services |

So the schema is migrated before the new service images start. If a sync
reverts image tags you just pushed, check that the root Application is
syncing the latest commit of `main` and not retrying an older revision.

## Database migrations

The schema is plain SQL in `infra/db/migrations`, applied by
[dbmate](https://github.com/amacneil/dbmate). In the cluster the `db-migrate`
Application runs a Job as an Argo CD Sync hook on every sync
(`infra/k8s/platform/db-migrate/job.yaml`): it waits for Cloud SQL, runs
`dbmate up`, then applies `grants.sql`.

- `dbmate up` applies every migration not yet recorded in the database, in
  file name order. Names are `<UTC timestamp>_<what>.sql`, so the order is the
  timestamp order.
- Kustomize cannot glob: a new migration file must also be listed in
  `infra/k8s/platform/db-migrate/kustomization.yaml`, or the Job never sees it.
- A migration that has run anywhere shared is never edited; a change is a new
  file (`infra/db/README.md`).
- Each file has a `-- migrate:down` section, but the Job only runs `up`.
  Deploying an older image tag leaves the newer schema in place.
- The Job retries twice and stops after 15 minutes. A failed Job leaves the
  `db-migrate` Application unhealthy, and the services in wave 4 wait.

Migrations on `main` today, in order:

| File | Adds |
| --- | --- |
| `20261125000001_tenants_repos_score_results` | Tenants, repositories, score results |
| `20261127000001_readonly_role` | The read-only role for people |
| `20261127000002_score_results_predictions` | Predictions on `score_results` |
| `20261128000001_tenant_keys` | Per-tenant data keys |
| `20261129000001_mined_prs` | The `mined_prs` history table |
| `20261203000001_corpus_loader` | The role that loads the public corpus into `mined_prs` |
| `20261203000002_outcome_prs` | The outcome labeller's table |
| `20261204000001_tenant_plan` | Plans and `plan_entitlements` |
| `20261205000001_explanations` | `explanations` |
| `20261206000001_explanation_attribution` | Score attribution |
| `20261207000001_tenant_settings` | Editable installation settings |
| `20261208000001_model_lifecycle` | The lifecycle role and model health |
| `20261211000001_repo_backfills` | History backfill progress |
| `20261212000001_retrain_requests` | "Retrain now" requests |
| `20261213000001_repo_settings` | Each `.github/riffle.yml`, as last read |
| `20261214000001_queue_changed_notify` | The notifications behind the dashboard's live queue |

Cloud SQL keeps a daily backup (seven kept) with point-in-time recovery, so
take note of the time before a sync that adds migrations.

## Configuration and contract versions

Every contract in `contracts/` carries its version in `x-riffle-version`.
The rules are in `contracts/README.md`:

- **Minor** adds optional keys or changes a default. **Major** renames or
  removes keys.
- A new field is added as optional, backfilled, then made required. Every
  consumer is bumped in the same change, which is why the images are built at
  one commit.

A `riffle.yml` declares `schema_version: "major.minor"`; the schema requires
`5.x`. The installation worker checks each file against the schema and keeps
the last valid one in force when a file is invalid, showing the error on the
Settings page. See [Configuration](/docs/configuration/overview) for the full
rules. Current versions are `org_config` 5.4 and `org_rules` 5.5; every
schema's history is in the [changelog](/docs/reference/changelog).

A change of GitHub App permissions is an upgrade step of its own: since the
optional comment, the App asks for Pull requests read and write, and each
existing installation must accept it on GitHub before a comment can be
posted.

Settings saved on the dashboard live in `tenant_settings` and are laid over
the contract defaults, so a minor bump that adds a key with a default needs
no action.

## Model versions

A model is not part of an upgrade: it lives in MLflow, not in an image. The
scorer serves `riffle-outcome-setup-g@champion` (or a repository's own
`riffle-outcome-<owner>-<repo>@champion`), checks the registry every minute
and swaps a new champion in whole, so a request never mixes two versions.
Every stored score keeps the `model_version` it was scored with.

| Event | What happens |
| --- | --- |
| A training run finishes | The version is registered without an alias |
| Daily 06:00 UTC, `promote-models` | Promotes a version only if it is not worse than the current champion; the old one becomes `@previous`; old versions are deleted |
| Live skill falls too far below validation skill | `promote-models` rolls a repository model's champion back; the global model's only with `RIFFLE_GLOBAL_AUTO_ROLLBACK=1`, off by default |

See [Model lifecycle](/docs/architecture/model-lifecycle) for the jobs and
their settings, and `pipelines/training/outcome/README.md` for promoting or
rolling back by hand with `promote.py`.

### Miner versions and retraining

The live pr-miner image contains the repo miner, whose version is in
`pipelines/ingestion/repo_miner/version.py` (7.3.0 on `main`). Every row
carries `miner_version`, and every registered model carries the miner version
it was trained on.

| Miner bump | Means | Effect after an upgrade |
| --- | --- | --- |
| Patch | Output identical | None |
| Minor | New flags or features, or fixed labels | None for scoring |
| Major | Columns or their meaning changed | The scorer refuses rows whose major differs from the model's: PRs are shown unranked with `invalid_input` until a model trained on the new major is registered and promoted |

So before deploying a commit that bumps the miner's major version, train and
register a model on data mined with that version, or accept that PRs are
unranked (still shown) until one is promoted. A model with no recorded miner
version is not checked.
