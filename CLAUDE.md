# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

The Next.js note above applies to `site/` only. That is where the `next` package and `node_modules/next/dist/docs/` live.

## What exists today vs. what is planned

Riffle is a self-hosted GitHub App that ranks pull requests by learned risk. The root `README.md` describes the target system: four services, pipelines, `libs/features/` and `docs/handbook.md`. **Most of that does not exist yet.** At the moment the repo contains:

- `contracts/`: JSON Schemas (draft 2020-12), the real source of truth, plus `gen_reference.py`.
- `docs/adr/`: numbered decision records. `docs/contracts.md` holds the schema version history.
- `docs/infra-handover.md`: the platform's state, how every CI job was checked, and what is pending, by who picks it up. Start there for infra work.
- `fixtures/config/`: example `riffle.yml` files; `contracts/tests/test_schemas_and_fixtures.py` checks they validate against `org_config.schema.json`.
- `site/`: the marketing page and `/docs` (Next.js 16, React 19, Tailwind 4, Bun). This is the only part that builds.
- `pipelines/ingestion/repo_miner/`: the repo miner, the primary source of training data. It writes three tables (see "Repo miner" below). Its `README.md` is the operator guide, `ARCHITECTURE.md` the full reference (why it is built this way, every stage, column, flag and file; also on the docs site as Architecture > Repo miner), and `version.py` holds its version. `pipelines/ingestion/README.md` holds the directory's rule that normalisation lives there.
- `pipelines/dags/`: Airflow DAGs (scheduling only; a smoke DAG and `riffle_miner`, which shows each miner stage from the run traces and then merges, checks and DVC-versions the tables, ADR 0017). `infra/docker/airflow/`: the Docker Compose stack that runs Airflow locally and on one VM, with its own README (ADR 0013).
- `pipelines/training/`: the shared loader (`frames.py`, which joins the miner's three tables into training frames), the at-open outcome features (`outcome_features.py`, ADR 0022) and the outcome model pipeline (`outcome/`: a standalone notebook that trains and evaluates setup G, its writeup, decision log and experiments; ADR 0023). The trained models are not in git; MLflow runs in the cluster (`infra/k8s/platform/mlflow`), and per-tenant training is `services/trainer` (a repo run reads `mined_prs` as its tenant under row-level security; its image is not built or deployed yet). `services/intake` (Go) is built: it verifies, dedupes and publishes webhooks, and its README lists its settings. `services/scorer` (Python) is built: it ranks each `pr-features` message with the model registered in MLflow (`riffle-outcome-setup-g@champion`), using the training notebook's model code and `outcome_features.py`; its README says how to upload the model and test it. The scorer uses a repo's own model (`riffle-outcome-{owner}-{repo}@champion`) when one is registered, else the global one, and reads history from the `mined_prs` table (ADR 0029); `pipelines/training/outcome/promote.py` decides `@champion` daily and prunes old versions (ADR 0030). `services/scorer/riffle_scorer/` is not part of the scorer: it is the model library the trainer imports (`bundle.py`, `registry.py`). `services/scorelog-writer` (Python) is built: it writes `score-log` as Parquet per tenant and day, encrypted with each tenant's data key from `tenant_keys` (ADR 0028). `services/pr-miner`, `services/explainer` and `services/app` are READMEs only. `infra/terraform` (GCP, written and validated, never applied: modules plus the roots `envs/staging` and `envs/staging-bootstrap`) and `infra/k8s` (what Argo CD deploys in the cluster) hold the platform; Terraform reads `infra/pubsub/topics.json`, and the migration Job in `infra/k8s/platform/db-migrate` applies `infra/db/migrations`. Each directory has a `README.md` that says what belongs there and which invariants it owns, so read it before adding code there.
- `infra/loki`, `infra/grafana`, `infra/alloy`, `infra/compose.logging.yaml`: the local logging stack (Loki stores logs, Alloy ships container logs and the gitignored `logs/` drop folder, Grafana shows them). Config only, one README each; run it from `infra/` (see `infra/README.md`). Each directory has a `README.md` that says what belongs there and which invariants it owns, so read it before adding code there. The miner's run traces reach this Loki through the team store (`infra/docker/riffle-data/server/loki.py`, joined by `compose.logs.yaml`), never through Alloy's drop folder (ADR 0017).

- `Makefile` and `.env.example` (repo root): `make bootstrap` (a virtualenv per suite under `.venv/`, Python 3.12 via uv or `python3.12`; bun install; go mod download), `make up`/`down`/`reset`/`seed`/`replay` (the local stack in `infra/docker/local`: Postgres with the migrations, Redis, Pub/Sub emulator, intake and the scorer, MLflow with `MLFLOW=1`; the scorer has no model there, so it scores unranked `model_unavailable`), `make test` (every CI test suite, `test-<job>` for one, with its own throwaway Postgres on port 55432), `make lint` (only what CI checks), `make build` (site and app) and `make train` (needs `RIFFLE_DATA`, the data release; it says so and exits without it). Keep `make test` in step with `.github/workflows/ci.yml` when a job changes.

## Commands

The site (run from `site/`; Bun 1.3.x, Node 22):

```bash
bun install --frozen-lockfile   # what CI runs; fails if bun.lock and package.json disagree
bun dev                         # runs scripts/build-docs.mjs, then next dev
bun run build                   # build-docs + next build; this is the whole CI check (typecheck + build + OG images)
bun run docs                    # regenerate components/docs/content.generated.ts only
bun run brand                   # regenerate brand icons from source SVGs
```

The site has no tests or linter. `bun run build` is its verification step.

Contracts (run from the repo root):

```bash
python contracts/gen_reference.py           # regenerate contracts/REFERENCE.md after any schema change
python contracts/gen_reference.py --check   # fails if REFERENCE.md is stale
```

Python tests (repo root; CI runs them, so keep them passing):

```bash
python -m pytest contracts/tests pipelines/ingestion/repo_miner/tests -q   # CI job `contracts`: core dependencies only
python -m pytest pipelines/training/tests pipelines/training/outcome/experiments infra/docker/airflow/tests infra/docker/riffle-data/tests -q    # CI job `pipelines` runs these and the miner tests, with pandas and pyarrow
python -m pytest infra/tests/test_logging_stack.py -q    # CI job `logging`: the logging stack's config, no containers
```

```bash
cd services/intake && go test -race ./...   # CI job `intake`: unit tests on in-memory Redis and Pub/Sub; messages checked against contracts/
```

```bash
cd services/scorer && python -m pytest tests -q   # CI job `scorer`: needs requirements.txt (the training image's model library versions); set SCORER_TEST_DATABASE_URL to also run the Postgres tests
cd services/scorelog-writer && python -m pytest tests -q   # CI job `scorelog-writer`; WRITER_TEST_DATABASE_URL for the Postgres tests
cd services/trainer && python -m pytest tests -q   # CI job `trainer`: fakes for Postgres, MLflow and the boosters
```

The miner tests need no network, no semgrep and no LLM; CI never runs those. Tests that need pandas skip themselves when it is absent.

## Repo miner (`pipelines/ingestion/repo_miner/`)

- **Three tables, on purpose:** the dataset (one row per closed PR), the snapshots (one row per PR moment while open) and commit features (one row per head commit). They have different grains, so they are joined at load time by `pipelines/training/frames.py`, never stored merged. Each has a contract: `mined_dataset`, `mined_snapshot`, `mined_commit_features`.
- **Contract changes go together:** a new or renamed column needs the schema, `contracts/REFERENCE.md`, a row in `docs/contracts.md` and a bump of `x-riffle-version` in the same PR. CI checks that the miner's columns match the schemas both ways, that rows validate and flatten losslessly (ADR 0012), and that each schema's recorded miner version is not ahead of `version.py`.
- **Bump `version.py`** when output changes (MAJOR: columns or their meaning for retraining; MINOR: new flags or fixed labels; PATCH: output-identical fixes). In the same PR, update `ARCHITECTURE.md` (the affected section and the version-history table) and the README if a flag changed. Where the code and `ARCHITECTURE.md` disagree, the code is right.
- **No repository-specific rules.** The miner must stay generic: no checks on a repo's name or owner, no per-repo thresholds. Repo lists and domain tags (`[domain: web-ts]`) are data in the `repos*.txt` files, not code.
- **Null is not a pass.** An unobserved label stays null (`ci_observed`, `label_bad_observed`); never coerce it.
- **Run output is local.** `ci_cache/`, `snapshots_raw/`, `health/`, `logs/`, `test_output/` and the dataset files (`*.parquet`, `*.jsonl`) are gitignored. A sharded run (`--shard K/N`) tags its files (`dataset_pc1of3.parquet`); `merge_shards.py` joins them.

## Site architecture

- **Docs content pipeline:** `site/scripts/build-docs.mjs` compiles `site/content/docs/*.md` and `contracts/REFERENCE.md` into `site/components/docs/content.generated.ts`. That file is gitignored and generated, so never edit it. Pages import it statically on purpose: reading files from computed paths made Turbopack trace the whole repo into the server bundle.
- **`site/components/docs/registry.ts` is the docs information architecture.** The sidebar, landing cards, prev/next pager and static routes all derive from `SECTIONS`. A page is added there, with `file` (under `content/docs`), `source` (a repo file rendered as-is, e.g. `REFERENCE.md`) or `outline` (a planned page rendered as a draft). Optionally it gets a `status` (`accepted | proposed | planned | generated | draft`).
- Markdown renders through `components/docs/markdown.tsx` (react-markdown + remark-gfm + rehype-slug, Shiki highlighting). ` ```mermaid ` blocks render via `beautiful-mermaid`.
- `/docs/search.json` serves a MiniSearch index. `/docs/ask` is "Ask AI" on Cloudflare Workers AI: it reads env `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_AI_TOKEN` and optionally `DOCS_ASK_*`, and its rate limits are kept in memory.
- `site/content/docs/*.md` restates material from the root README and `contracts/README.md` for readers. When you change an invariant, contract or architecture fact, update both places.
- Deployed on Vercel with Root Directory = `site`.

## Contracts rules

`contracts/README.md` is authoritative. The rules that matter most when editing:

- Any schema change is breaking. Add new fields as optional, backfill, then make them required. Bump every consumer in the same PR.
- After changing a schema, regenerate `REFERENCE.md`, add a row to `docs/contracts.md`, and bump `x-riffle-version`. Minor versions add optional keys or change defaults; major versions rename or remove keys.
- `x-riffle-*` keywords (merge strategy, org-only, sink, model columns, phase, decision-pending, code-checks) carry semantics that loaders and the compiler rely on. Preserve them.
- `null` means "not declared / not enough history" and `0` means "measured, found none". Never coerce one into the other. `explanation` stays nullable.
- Settings (`org_config`) never change what the model sees. Anything that does belongs in `org_rules`, which is hashed into `model_version`.

## Invariants (from README; breaking one is a bug even if tests pass)

- Scoring is idempotent per `delivery_id`.
- One pinned `model_version` per request.
- Scoring is point-in-time, with no leakage.
- Tenants get fair shares.
- Training runs under backpressure.
- The system fails open: an unranked PR is still shown.
- The explainer is optional, and the LLM is never on the scoring/correctness path.
- Nothing leaves the installation by default.
- Riffle never merges, auto-approves or hides a PR.

## Workflow conventions

- **Branch names are enforced by CI (ADR 0003):** `<prefix>/<kebab-description>`, using one of these prefixes: `intake scorer explainer app miner compiler pipelines infra site docs ci chore fix deps`.
- Every change goes through a PR. Merges are squash only, and branches are rebased on `main`, not merged. The `protect-main` ruleset needs one approving review and the `build` and `branch-name` checks, with branches up to date; an admin can bypass the review on their own PRs.
- Dependabot is off: no `.github/dependabot.yml`, and Dependabot security updates are disabled in the repo settings, so it opens no PRs. Dependencies are bumped by hand on a `deps/` branch.
- Changes to `contracts/` need approval from every affected owner (see `.github/CODEOWNERS`).
- A PR that implements a decision needs its ADR. Write ADRs following `docs/adr/PROMPT.md` exactly:
  - Use the next free `NNNN` and never renumber.
  - Status stays `Proposed` unless the owners agreed.
  - Never edit an Accepted decision; supersede it with a new ADR.
  - Use British spelling, plain language, no emoji, and no invented facts (unknowns go under `## Open`).
- When adding CI for a new service, add a separate job per service instead of extending the `site` build job. CI (`.github/workflows/ci.yml`) has one job per area: `build` (the site), `contracts` (schemas, flat form and the miner on core dependencies), `pipelines` (miner, training loader and Airflow scripts, with pandas), `model-gates`, `logging`, `intake`, `scorer`, `trainer`, `scorelog-writer` and `terraform`. Only `build` and `branch-name` are required checks. `images.yml` builds and pushes the service images.
