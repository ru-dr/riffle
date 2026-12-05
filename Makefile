# Riffle on a developer laptop. `make help` lists the targets.
#
# Python: one virtualenv per suite under .venv/ (the services pin different versions of the same libraries), on
# Python 3.12 like CI. With uv installed it fetches 3.12 itself; without it, python3.12 must be on the PATH.
# The local stack (Postgres, Redis, Pub/Sub emulator, intake, scorer; MLflow opt-in) is infra/docker/local/compose.yaml.

SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help

PY_VERSION ?= 3.12
UV ?= $(shell command -v uv 2>/dev/null)
PYTHON ?= $(shell command -v python$(PY_VERSION) 2>/dev/null || command -v python3)
VENV := .venv
LOCAL := infra/docker/local
ENV_FILE := $(if $(wildcard .env),.env,.env.example)
COMPOSE := docker compose -f $(LOCAL)/compose.yaml --env-file $(ENV_FILE)
# The MLflow registry is opt-in (about 2 GB of memory): make up MLFLOW=1. down, reset, ps and logs cover it anyway.
MLFLOW ?=
COMPOSE_UP := $(COMPOSE) $(if $(MLFLOW),--profile mlflow)
COMPOSE_ALL := $(COMPOSE) --profile mlflow

# make test's own Postgres (infra/docker/local/testdb.sh); set TEST_DATABASE_URL to use another empty database.
TEST_POSTGRES_PORT ?= 55432
TEST_DATABASE_URL ?=

# ---- virtualenvs -------------------------------------------------------------------------------------------------
# $(call venv,<name>,<pip install arguments>): a fresh .venv/<name>, rebuilt when its requirement files change.
# Every venv has pip (uv: --seed): the repo miner's tests install the TUI's dependencies with pip when they are
# missing (repo_miner/deps.py), as they do in CI.
define venv
	@echo "==> .venv/$(1)"
	@rm -rf $(VENV)/$(1)
	@if [ -n "$(UV)" ]; then \
	  $(UV) venv -q --seed --python $(PY_VERSION) $(VENV)/$(1) && $(UV) pip install -q --python $(VENV)/$(1)/bin/python $(2); \
	else \
	  $(PYTHON) -c 'import sys; v = "%d.%d" % sys.version_info[:2]; v == "$(PY_VERSION)" or print("warning: python " + v + ", CI uses $(PY_VERSION); install uv or python$(PY_VERSION)")'; \
	  $(PYTHON) -m venv $(VENV)/$(1) && $(VENV)/$(1)/bin/pip install -q --upgrade pip && $(VENV)/$(1)/bin/pip install -q $(2); \
	fi
	@touch $(VENV)/$(1)/.installed
endef

# What each CI job installs (.github/workflows/ci.yml).
$(VENV)/contracts/.installed: Makefile
	$(call venv,contracts,pytest jsonschema pyyaml)
$(VENV)/pipelines/.installed: Makefile
	$(call venv,pipelines,pytest jsonschema pyyaml pandas pyarrow duckdb lizard matplotlib 'psycopg[binary]')
$(VENV)/trainer/.installed: services/trainer/requirements.txt
	$(call venv,trainer,-r services/trainer/requirements.txt pytest)
$(VENV)/%/.installed: services/%/requirements.txt services/%/requirements-dev.txt
	$(call venv,$*,-r services/$*/requirements.txt -r services/$*/requirements-dev.txt)

PY_SERVICES := scorer scorelog-writer trainer outcome-labeler pr-miner app-github explainer
VENVS := contracts pipelines $(PY_SERVICES)

services/app/node_modules/.bun-ok: services/app/bun.lock services/app/package.json
	cd services/app && bun install --frozen-lockfile
	@touch $@
site/node_modules/.bun-ok: site/bun.lock site/package.json
	cd site && bun install --frozen-lockfile
	@touch $@

.PHONY: help bootstrap
help: ## This list
	@grep -hE '^[a-z][a-zA-Z_-]*:.*## ' $(MAKEFILE_LIST) | awk -F ':.*## ' '{printf "  %-18s %s\n", $$1, $$2}'

bootstrap: $(VENVS:%=$(VENV)/%/.installed) services/app/node_modules/.bun-ok site/node_modules/.bun-ok ## Install every suite's dependencies (venvs, bun install, go mod download)
	cd services/intake && go mod download
	@[ -f .env ] || { cp .env.example .env; echo "==> wrote .env from .env.example"; }
	@echo "bootstrap done"

# ---- local stack -------------------------------------------------------------------------------------------------
.PHONY: up infra-up down reset ps logs seed replay
up: ## Start Postgres (migrated), Redis, the Pub/Sub emulator, intake and the scorer (MLFLOW=1 adds a model registry)
	$(COMPOSE_UP) up -d --build --wait
	@$(COMPOSE_ALL) ps --format 'table {{.Service}}\t{{.Status}}\t{{.Ports}}'

infra-up: ## Start only Postgres (migrated), Redis and the Pub/Sub emulator (MLFLOW=1 adds the registry)
	$(COMPOSE_UP) up -d --wait postgres migrate grants redis pubsub pubsub-init $(if $(MLFLOW),mlflow)

down: ## Stop the local stack; the database and the registry are kept
	$(COMPOSE_ALL) down

reset: ## Stop the local stack and delete its volumes
	$(COMPOSE_ALL) down -v

ps: ## Show the local stack
	$(COMPOSE_ALL) ps -a

SERVICE ?=
logs: ## Follow the local stack's logs (SERVICE=scorer for one)
	$(COMPOSE_ALL) logs -f $(SERVICE)

seed: $(VENV)/pipelines/.installed ## Load the fixture tenant (tenants, repos, settings, mined_prs, score_results)
	$(VENV)/pipelines/bin/python $(LOCAL)/seed.py --env-file $(ENV_FILE)

FIXTURE ?= fixtures/pr_features/pull_request.opened.json
replay: ## Send a fixture through the stack: FIXTURE=fixtures/webhooks/<event>.<action>.json to intake, or a pr_features file to the scorer (default)
	python3 $(LOCAL)/replay.py $(FIXTURE) --env-file $(ENV_FILE)

# ---- training ----------------------------------------------------------------------------------------------------
# The outcome model (setup G) is trained by pipelines/training/outcome/pipeline.ipynb in the training image. It needs
# the mined data release, which is not in git: point RIFFLE_DATA at it (a .parquet file).
RIFFLE_DATA ?=
RIFFLE_FAST ?=
TRAIN_OUT ?= out/train
.PHONY: train
train: ## Train the outcome model in the training image: RIFFLE_DATA=/path/to/dataset_merged.parquet [RIFFLE_FAST=1]
	@if [ -z "$(RIFFLE_DATA)" ]; then \
	  echo "make train needs the mined data release, which is not in git."; \
	  echo "  Set RIFFLE_DATA to its parquet file: make train RIFFLE_DATA=/path/to/dataset_merged.parquet"; \
	  echo "  (RIFFLE_FAST=1 trains on 5 repos in about 5 minutes; the full run takes about 30 on 16 cores.)"; \
	  echo "  Where to get it and what the run does: pipelines/training/outcome/README.md and"; \
	  echo "  infra/docker/outcome-training/Dockerfile. Per-repo models are trained in the cluster by"; \
	  echo "  services/trainer (its image is not built yet)."; \
	  exit 2; \
	fi
	@[ -f "$(RIFFLE_DATA)" ] || { echo "RIFFLE_DATA=$(RIFFLE_DATA) does not exist"; exit 2; }
	docker build -f infra/docker/outcome-training/Dockerfile -t riffle-outcome-training:local .
	mkdir -p $(TRAIN_OUT)
	docker run --rm -v "$$(cd "$$(dirname "$(RIFFLE_DATA)")" && pwd):/data:ro" -v "$$(pwd)/$(TRAIN_OUT):/out" \
	  -e RIFFLE_DATA="/data/$$(basename "$(RIFFLE_DATA)")" $(if $(RIFFLE_FAST),-e RIFFLE_FAST=1) \
	  riffle-outcome-training:local
	@echo "Results in $(TRAIN_OUT). To serve the model locally, start the registry (make up MLFLOW=1, localhost:5000):"
	@echo "  see 'Uploading the model' in services/scorer/README.md, with --tracking-uri http://localhost:5000"

# ---- tests (the commands of .github/workflows/ci.yml) ------------------------------------------------------------
TEST_SUITES := test-contracts test-pipelines test-model-gates test-logging test-intake test-scorer \
               test-scorelog-writer test-trainer test-outcome-labeler test-pr-miner test-app-github \
               test-explainer test-app
.PHONY: test $(TEST_SUITES)

test: ## Every CI test suite, with a throwaway Postgres for the database tests (suites: make help)
	@if [ -n "$(TEST_DATABASE_URL)" ]; then \
	  $(MAKE) --no-print-directory -k $(TEST_SUITES); \
	else \
	  TEST_POSTGRES_PORT=$(TEST_POSTGRES_PORT) $(LOCAL)/testdb.sh start; \
	  trap '$(LOCAL)/testdb.sh stop' EXIT; \
	  $(MAKE) --no-print-directory -k $(TEST_SUITES) \
	    TEST_DATABASE_URL=postgresql://postgres:pw@localhost:$(TEST_POSTGRES_PORT)/postgres; \
	fi

test-contracts: $(VENV)/contracts/.installed ## CI job contracts: schemas, REFERENCE.md, the miner on core dependencies
	$(VENV)/contracts/bin/python contracts/gen_reference.py --check
	$(VENV)/contracts/bin/python -m pytest contracts/tests pipelines/ingestion/repo_miner/tests -q

test-pipelines: $(VENV)/pipelines/.installed ## CI job pipelines (the corpus load and model health use Postgres)
	$(VENV)/pipelines/bin/python -m pytest pipelines/ingestion/repo_miner/tests -q
	CORPUS_TEST_DATABASE_URL=$(TEST_DATABASE_URL) $(VENV)/pipelines/bin/python -m pytest pipelines/ingestion/corpus_load/tests -q
	HEALTH_TEST_DATABASE_URL=$(TEST_DATABASE_URL) $(VENV)/pipelines/bin/python -m pytest pipelines/training/tests -q
	$(VENV)/pipelines/bin/python -m pytest pipelines/training/outcome/experiments -q
	$(VENV)/pipelines/bin/python -m pytest infra/docker/airflow/tests -q
	$(VENV)/pipelines/bin/python -m pytest infra/docker/riffle-data/tests -q

test-model-gates: $(VENV)/pipelines/.installed ## CI job model-gates, against the eval reports on origin/main
	@rm -rf $(VENV)/baseline && mkdir -p $(VENV)/baseline
	@git archive origin/main pipelines/training/outcome/eval 2>/dev/null | tar -x -C $(VENV)/baseline \
	  || echo "no outcome eval reports on origin/main: the regression checks are skipped"
	$(VENV)/pipelines/bin/python pipelines/training/outcome/model_gates.py \
	  --baseline $(VENV)/baseline/pipelines/training/outcome/eval

test-logging: $(VENV)/pipelines/.installed ## CI job logging
	$(VENV)/pipelines/bin/python -m pytest infra/tests/test_logging_stack.py -q

test-intake: ## CI job intake: go test -race
	cd services/intake && go test -race ./...

test-scorer: $(VENV)/scorer/.installed ## CI job scorer
	cd services/scorer && SCORER_TEST_DATABASE_URL=$(TEST_DATABASE_URL) ../../$(VENV)/scorer/bin/python -m pytest tests -q

test-scorelog-writer: $(VENV)/scorelog-writer/.installed ## CI job scorelog-writer
	cd services/scorelog-writer && WRITER_TEST_DATABASE_URL=$(TEST_DATABASE_URL) ../../$(VENV)/scorelog-writer/bin/python -m pytest tests -q

test-trainer: $(VENV)/trainer/.installed ## CI job trainer
	cd services/trainer && ../../$(VENV)/trainer/bin/python -m pytest tests -q

test-outcome-labeler: $(VENV)/outcome-labeler/.installed ## CI job outcome-labeler
	cd services/outcome-labeler && LABELER_TEST_DATABASE_URL=$(TEST_DATABASE_URL) ../../$(VENV)/outcome-labeler/bin/python -m pytest tests -q

test-pr-miner: $(VENV)/pr-miner/.installed ## CI job pr-miner
	cd services/pr-miner && ../../$(VENV)/pr-miner/bin/python -m pytest tests -q

test-app-github: $(VENV)/app-github/.installed ## CI job app-github
	cd services/app-github && ../../$(VENV)/app-github/bin/python -m pytest tests -q

test-explainer: $(VENV)/explainer/.installed ## CI job explainer
	cd services/explainer && EXPLAINER_TEST_DATABASE_URL=$(TEST_DATABASE_URL) ../../$(VENV)/explainer/bin/python -m pytest tests -q

test-app: services/app/node_modules/.bun-ok ## CI job app: bun test (its build is in make build)
	cd services/app && APP_TEST_DATABASE_URL=$(TEST_DATABASE_URL) bun test

# ---- builds ------------------------------------------------------------------------------------------------------
.PHONY: build build-site build-app
build: build-site build-app ## The Next.js builds CI runs: the site (job build) and the app (job app)

build-site: site/node_modules/.bun-ok ## CI job build: the site (typecheck, build, OG images)
	cd site && bun run build

build-app: services/app/node_modules/.bun-ok ## The app's Next.js build and worker bundle
	cd services/app && bun run build

# ---- lint (only what CI already checks) --------------------------------------------------------------------------
LINTS := lint-contracts lint-go lint-terraform lint-branch
.PHONY: lint $(LINTS)
lint: ## Every check CI runs that is not a test: REFERENCE.md, gofmt and go vet, terraform fmt and validate, branch name
	@$(MAKE) --no-print-directory -k $(LINTS)

lint-contracts: $(VENV)/contracts/.installed ## contracts/REFERENCE.md is up to date
	$(VENV)/contracts/bin/python contracts/gen_reference.py --check

lint-go: ## gofmt and go vet on intake
	cd services/intake && { out=$$(gofmt -l .); [ -z "$$out" ] || { echo "not gofmt-ed:"; echo "$$out"; exit 1; }; }
	cd services/intake && go vet ./...

lint-terraform: ## terraform fmt -check and validate on every environment root (no backend, nothing planned)
	terraform -chdir=infra/terraform fmt -check -recursive
	for env in staging staging-bootstrap; do \
	  terraform -chdir=infra/terraform/envs/$$env init -backend=false -input=false >/dev/null && \
	  terraform -chdir=infra/terraform/envs/$$env validate; \
	done

lint-branch: ## The branch name follows ADR 0003 (CI job branch-name)
	@b=$$(git rev-parse --abbrev-ref HEAD); \
	if [ "$$b" = main ] || [ "$$b" = HEAD ]; then echo "on $$b: no branch name to check"; exit 0; fi; \
	if [[ "$$b" =~ ^(intake|scorer|explainer|app|miner|compiler|pipelines|infra|site|docs|ci|chore|fix|deps)/[a-z0-9]+(-[a-z0-9]+)*$$ ]]; then \
	  echo "ok: $$b"; \
	else \
	  echo "branch '$$b' does not follow docs/adr/0003-branch-and-merge-rules.md: <prefix>/<kebab-description>"; exit 1; \
	fi
