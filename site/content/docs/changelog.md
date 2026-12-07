Riffle has no numbered releases yet: an installation runs one commit of
`main`, and its images are tagged with that commit (see
[Upgrading](/docs/operations/upgrading)). This page is built from the history
of `main`. Every change is one squash-merged pull request, linked by number.
Dependency bumps and site styling are left out.

Three things do carry versions, and they are listed at the end: the
contracts, the repo miner and the trained model.

## Breaking changes and migrations

| Change | What to do |
| --- | --- |
| Repo miner 7.0.0: audit fixes to labels, leakage and null versus 0 ([#105](https://github.com/ru-dr/riffle/pull/105)) | Re-mine before retraining. A model trained on miner 6.x does not score rows from 7.x: the scorer marks them `invalid_input` |
| Lean production `main` ([#242](https://github.com/ru-dr/riffle/pull/242)) | Architecture decision records, research tooling and long comments moved to the `dev` branch. Nothing to do for an installation |
| `org_rules` 5.0: split from the combined organisation config ([#2](https://github.com/ru-dr/riffle/pull/2)) | Rename `scope` to `level`; move `per_repo_layer`, `disabled_features` and label weights out of settings |
| The App's Pull requests permission is now read and write, for the optional comment ([#258](https://github.com/ru-dr/riffle/pull/258)) | Accept the new permission in each installation's settings on GitHub; until then no comment is posted, and the check run still is |
| New database migrations (every month from November) | None: the `db-migrate` Job applies them on the next sync, before the services start |

Every other contract change so far is a minor version: optional keys with
defaults, or a new unranked reason.

## December 2026

**Production platform and setup**

- The setup runs unattended on a fresh fork: it asks every question first,
  retries Terraform on Google rate limits and turns on the fork's Actions.
  Global training no longer trips Kueue's readiness timeout, and an optional
  dataset question (`DATASET_FILE`) trains and promotes the first model
  during setup ([#256](https://github.com/ru-dr/riffle/pull/256)).
- A guided install, `./setup.sh`, as a Go terminal wizard, and a production
  README ([#244](https://github.com/ru-dr/riffle/pull/244)).
- Optional alert channels for Slack, PagerDuty and webhooks
  ([#247](https://github.com/ru-dr/riffle/pull/247)), HTTPS on the Gateway
  with a managed certificate ([#248](https://github.com/ru-dr/riffle/pull/248)),
  Identity-Aware Proxy in front of Grafana and Argo CD
  ([#249](https://github.com/ru-dr/riffle/pull/249)), and error tracking with
  the Sentry SDKs, off by default
  ([#250](https://github.com/ru-dr/riffle/pull/250)).
- `main` made lean for production; the docs site restored on it
  ([#242](https://github.com/ru-dr/riffle/pull/242),
  [#243](https://github.com/ru-dr/riffle/pull/243)).
- A Makefile, `.env.example` and the local stack behind `make up`, `seed`,
  `replay` and `test` ([#234](https://github.com/ru-dr/riffle/pull/234)).
- First staging deployment on GKE Autopilot, with fixes to sync order, pod
  security and log collection
  ([#168](https://github.com/ru-dr/riffle/pull/168) to
  [#176](https://github.com/ru-dr/riffle/pull/176)).
- Argo Workflows and the tenant backfill template
  ([#229](https://github.com/ru-dr/riffle/pull/229)).

**Services**

- The dashboard with one place per thing: everything per repository (ranking
  on or off, model, health, retraining, backfill) on the Repositories page,
  the model lifecycle thresholds in a collapsed section of Settings, and one
  set of terms ([#257](https://github.com/ru-dr/riffle/pull/257)).
- An optional comment on each pull request with its band only, edited in
  place, off by default and turned on in Settings, On GitHub (ADR 0020,
  `org_config` 5.3). The App now asks for Pull requests: write; existing
  installations must accept it on GitHub
  ([#258](https://github.com/ru-dr/riffle/pull/258)).
- `.github/riffle.yml` read on install and on pushes to the default branch
  into per-repository settings (`repo_settings`); the scorer merges the
  dashboard's settings with the organisation's and the repository's file, and
  the Settings page lists the files in force and their errors
  ([#259](https://github.com/ru-dr/riffle/pull/259)).
- A live queue over server-sent events, keyboard shortcuts, a row's top
  reasons inline, first-run steps and a "stale" tag for a score behind the
  PR's head ([#261](https://github.com/ru-dr/riffle/pull/261)).
- Shadow and off modes: shadow ranks and learns but posts nothing to GitHub;
  off lists new pull requests unranked with `mode_off` (`org_config` 5.4,
  `score_result` and `score_log` 1.3)
  ([#265](https://github.com/ru-dr/riffle/pull/265)).
- The pr-miner: live pull request rows from the repo miner, used as a library
  ([#180](https://github.com/ru-dr/riffle/pull/180),
  [#182](https://github.com/ru-dr/riffle/pull/182)).
- The outcome labeller writes labels to `mined_prs` from outcome events that
  intake now publishes ([#179](https://github.com/ru-dr/riffle/pull/179),
  [#183](https://github.com/ru-dr/riffle/pull/183)).
- The dashboard and installation worker
  ([#181](https://github.com/ru-dr/riffle/pull/181)), with the review-queue
  band as a neutral check run on GitHub
  ([#178](https://github.com/ru-dr/riffle/pull/178)).
- Free and pro plans ([#189](https://github.com/ru-dr/riffle/pull/189)).
- A pull request page with diff, CI, activity and the score's explanation
  ([#190](https://github.com/ru-dr/riffle/pull/190)), and a fluid layout with
  a sidebar ([#195](https://github.com/ru-dr/riffle/pull/195),
  [#200](https://github.com/ru-dr/riffle/pull/200),
  [#205](https://github.com/ru-dr/riffle/pull/205)).
- Editable installation settings
  ([#206](https://github.com/ru-dr/riffle/pull/206),
  [#215](https://github.com/ru-dr/riffle/pull/215),
  [#220](https://github.com/ru-dr/riffle/pull/220)), with a Model section
  ([#225](https://github.com/ru-dr/riffle/pull/225)).
- Reasons for each score from SHAP in the scorer, and an opt-in AI summary
  ([#191](https://github.com/ru-dr/riffle/pull/191)); score attribution
  ([#197](https://github.com/ru-dr/riffle/pull/197)), later shown as a
  waterfall instead of a radial graph
  ([#254](https://github.com/ru-dr/riffle/pull/254)); an OpenAI-compatible
  provider ([#209](https://github.com/ru-dr/riffle/pull/209)); the AI summary
  only on demand, from an "Ask AI" button
  ([#217](https://github.com/ru-dr/riffle/pull/217)).

**Model lifecycle and history**

- The public corpus loaded into `mined_prs`
  ([#177](https://github.com/ru-dr/riffle/pull/177)).
- Drift, live calibration, automatic rollback and scheduled retraining, set
  per tenant ([#212](https://github.com/ru-dr/riffle/pull/212)), run in the
  cluster ([#222](https://github.com/ru-dr/riffle/pull/222)).
- A history backfill when a repository is enabled
  ([#226](https://github.com/ru-dr/riffle/pull/226),
  [#231](https://github.com/ru-dr/riffle/pull/231),
  [#239](https://github.com/ru-dr/riffle/pull/239)), with its progress on the
  Repositories page and "Retrain now"
  ([#232](https://github.com/ru-dr/riffle/pull/232)).
- An hourly dispatcher that starts a retrain only when a request waits
  ([#235](https://github.com/ru-dr/riffle/pull/235)); repository retrains at 1
  CPU and 4 GiB ([#238](https://github.com/ru-dr/riffle/pull/238)).
- MLflow garbage collection weekly
  ([#185](https://github.com/ru-dr/riffle/pull/185)).
- The score log reader beside the training loader
  ([#227](https://github.com/ru-dr/riffle/pull/227),
  [#245](https://github.com/ru-dr/riffle/pull/245)).
- Setup G compared on dataset v0.1 and the cleaned v0.2
  ([#241](https://github.com/ru-dr/riffle/pull/241)).

## November 2026

- The production architecture on GCP in Terraform and Kubernetes manifests,
  with intake, the scorer, the scorelog-writer and model promotion
  ([#147](https://github.com/ru-dr/riffle/pull/147)); the scorer and trainer
  services and their images ([#143](https://github.com/ru-dr/riffle/pull/143),
  [#159](https://github.com/ru-dr/riffle/pull/159),
  [#162](https://github.com/ru-dr/riffle/pull/162)).
- `promote.py` is the only thing that moves `@champion`
  ([#156](https://github.com/ru-dr/riffle/pull/156)); the trainer reads a
  repository run's rows as its tenant
  ([#151](https://github.com/ru-dr/riffle/pull/151)).
- Point-in-time features for the at-open outcome model
  ([#133](https://github.com/ru-dr/riffle/pull/133)) and the setup G model
  pipeline ([#134](https://github.com/ru-dr/riffle/pull/134)), with a CI
  comment when the model gates fail
  ([#137](https://github.com/ru-dr/riffle/pull/137)).
- `ci-snapshot` saves CI results before GitHub's 90-day retention
  ([#146](https://github.com/ru-dr/riffle/pull/146)).
- A single-model evaluation script
  ([#122](https://github.com/ru-dr/riffle/pull/122)).
- Decision records 0014 and 0019 to 0032, among them the score log, pooled
  tenants with per-tenant keys, ranking from predicted labels and rank only on
  the pull request ([#82](https://github.com/ru-dr/riffle/pull/82),
  [#125](https://github.com/ru-dr/riffle/pull/125),
  [#127](https://github.com/ru-dr/riffle/pull/127),
  [#129](https://github.com/ru-dr/riffle/pull/129),
  [#139](https://github.com/ru-dr/riffle/pull/139),
  [#140](https://github.com/ru-dr/riffle/pull/140),
  [#147](https://github.com/ru-dr/riffle/pull/147),
  [#161](https://github.com/ru-dr/riffle/pull/161),
  [#167](https://github.com/ru-dr/riffle/pull/167)).
- Clean-up: the undeployed HTTP inference API, the AIDev package and the
  experiments setup G replaced were removed
  ([#155](https://github.com/ru-dr/riffle/pull/155),
  [#157](https://github.com/ru-dr/riffle/pull/157),
  [#158](https://github.com/ru-dr/riffle/pull/158)); Dependabot stopped
  opening pull requests ([#150](https://github.com/ru-dr/riffle/pull/150)); CI
  runs each job only when its files change
  ([#154](https://github.com/ru-dr/riffle/pull/154)).
- The architecture canvas and slide deck on the site
  ([#138](https://github.com/ru-dr/riffle/pull/138),
  [#164](https://github.com/ru-dr/riffle/pull/164)).

## October 2026

- The repo miner reached `main` at 2.2.0
  ([#53](https://github.com/ru-dr/riffle/pull/53)) and went from 3.0.0 to
  7.2.1 this month ([#58](https://github.com/ru-dr/riffle/pull/58) to
  [#121](https://github.com/ru-dr/riffle/pull/121)): PR snapshots, date-window
  selection, training targets, exact resume, a terminal UI, a team store for
  mined data with join codes, the 7.0.0 audit fixes, and run tracking on a
  shared Loki.
- Contracts for the miner's tables, every field described, and a lossless
  flat form for all contract data
  ([#54](https://github.com/ru-dr/riffle/pull/54),
  [#55](https://github.com/ru-dr/riffle/pull/55),
  [#57](https://github.com/ru-dr/riffle/pull/57)).
- The training loader that joins the miner's three tables
  ([#73](https://github.com/ru-dr/riffle/pull/73)), and a CI job with
  contract-sync tests for them ([#76](https://github.com/ru-dr/riffle/pull/76)).
- The Airflow stack ([#56](https://github.com/ru-dr/riffle/pull/56)), the
  local logging stack with Loki, Alloy and Grafana
  ([#113](https://github.com/ru-dr/riffle/pull/113)), and Terraform for AIDev
  ingestion ([#109](https://github.com/ru-dr/riffle/pull/109)).
- The miner's reference, `ARCHITECTURE.md`
  ([#77](https://github.com/ru-dr/riffle/pull/77)).
- Decision records 0007 to 0011
  ([#24](https://github.com/ru-dr/riffle/pull/24),
  [#25](https://github.com/ru-dr/riffle/pull/25),
  [#53](https://github.com/ru-dr/riffle/pull/53)).

## September 2026

- The repository, the README, the landing page and the monorepo layout with a
  README per directory.
- CI and repository rules ([#1](https://github.com/ru-dr/riffle/pull/1)); branch
  names and squash merges enforced
  ([#6](https://github.com/ru-dr/riffle/pull/6)).
- The first contracts: organisation config, rules, mined features and outcome
  import ([#2](https://github.com/ru-dr/riffle/pull/2)).
- Decision records 0001 to 0005
  ([#5](https://github.com/ru-dr/riffle/pull/5),
  [#8](https://github.com/ru-dr/riffle/pull/8),
  [#9](https://github.com/ru-dr/riffle/pull/9)).
- The docs site with search and Ask AI
  ([#20](https://github.com/ru-dr/riffle/pull/20),
  [#21](https://github.com/ru-dr/riffle/pull/21)).

## Contract versions

Each schema's current version is its `x-riffle-version`. The full history,
with the migration for each version, is `docs/contracts.md` on the `dev`
branch.

| Contract | Current | History |
| --- | --- | --- |
| `org_rules` | 5.5 | 5.0 split from the combined config; 5.1 to 5.3 label and mining options; 5.4 the merge-outcome target; 5.5 `model.lifecycle` |
| `org_config` | 5.4 | 5.0 first merged version; 5.1 `ranking.mode` and `rank_bands.min_scored_prs`; 5.2 `monitoring.drift`; 5.3 `pr_output.post_comment` off by default, for the band-only comment; 5.4 what each `mode` does |
| `mined_dataset` | 1.3 | 1.0 miner 2.2.0's 199 columns; 1.1 provenance; 1.2 targets; 1.3 non-input and diff-derived keywords (miner 7.0.0) |
| `mined_snapshot` | 1.4 | Follows `mined_dataset`; 1.3 snapshot weights |
| `mined_commit_features` | 1.1 | 1.1 diff-derived keyword, no column change |
| `score_result`, `score_log` | 1.3 | 1.1 unranked reason `plan_limit`; 1.2 `repo_disabled`; 1.3 `mode_off`, and an optional `mode` on `score_result` |
| `explanation` | 1.1 | 1.1 optional `attribution` |
| `mined_history` | 1.1 | 1.1 marked deprecated, no key change |
| `pr_event`, `pr_features`, `installation_event`, `outcome_event`, `outcome_import`, `mined_features` | 1.0 | First versions |

## Repo miner versions

The version is in `pipelines/ingestion/repo_miner/version.py`; every version
is described in the miner's `ARCHITECTURE.md` on the dev branch (section 21). Major versions,
which change columns or their meaning and so need a retrain:

| Version | Change |
| --- | --- |
| 2.0.0 | Merge-outcome target on by default; features from the pull request as it opened |
| 3.0.0 | The LLM fits the plan's quota; no row without its LLM answer |
| 4.0.0 | Date-window selection, history lead-in, bot and agent split, provenance columns |
| 5.0.0 | Training targets, flaky-check detection, maintainers from history |
| 6.0.0 | A cap on training pull requests, snapshot weights |
| 7.0.0 | Audit fixes to labels, leakage and null versus 0; re-mine before retraining |

Since 7.0.0: 7.1.0 run tracking, and a new version no longer re-mines earlier
work; 7.2.0 a timed-out blame is null, not 0; 7.2.1 and 7.2.2 resume fixes;
7.3.0 the miner as a library for one open pull request, used by the pr-miner.

## Datasets

Mined datasets are published as GitHub releases: `dataset-v0.2`, "Mined
dataset v0.2 (cleaned)". The `ci-snapshot-v1` release holds the prebuilt
`ci-snapshot` binaries.
