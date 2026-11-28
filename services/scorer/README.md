# scorer (Python)

Consumes `PrEvent`, extracts features, ranks with the tenant model, asks the
explainer for a sentence, writes `ScoreResult`.

Invariants: idempotent per delivery ID; feature extractor and model version
resolved together and pinned per request; fail open — if scoring fails the PR
still reaches the queue, unranked and flagged.

## Inference API

`riffle_scorer` serves the at-open outcome model (ADR 0023) over HTTP. The caller sends a mined feature row — the
repo miner's output for one PR as it opened, plus that PR's history features — and gets back the probability
columns of the team's output contract.

```bash
MLFLOW_TRACKING_URI=http://localhost:5000 uvicorn riffle_scorer.api:app --port 8080
```

| Route | What it does |
| --- | --- |
| `POST /inference` | One PR (`{"pr": {...}}`) or many (`{"prs": [...]}`) -> probabilities |
| `GET /features` | What a request must carry, from the model that serves `?repo=` |
| `GET /health` | Registry, alias, cache and loaded bundles; 503 when the registry is unreachable |
| `GET /ready` | 200 once a model has been resolved at least once |
| `GET /metrics` | Prometheus counters: `riffle_scorer_requests_total`, `riffle_scorer_rows_total{result=...}`, `riffle_scorer_model_errors_total`, `riffle_scorer_seconds_total`, `riffle_scorer_models_loaded` |
| `POST /reload` | Forget the loaded bundles and resolve `@champion` again, after a retrain |

### What the service does, and what it does not

| Step | Where |
| --- | --- |
| The miner's columns for a live PR (`LA`, `EXP`, hotspots, LLM answers, scanners) | The caller, from the repo miner pipeline |
| The 23 history features (`ah_*`, `rh*`) | The caller: they describe the author's and the repo's earlier PRs, which one request does not contain |
| The consolidated columns (`c_churn`, `c_delete_share`, `c_llm_flags` …) | Here, with the same code training used |
| Encoding, blank rules, the model's category levels | Here |
| Resolving `@champion`, downloading and caching the model | Here |
| Three members per seed, calibration, blend, reasons, post-merge labels | Here |
| Banding and ranking the queue | The caller |

### The request

`GET /features` is the authoritative list: the model's own feature list minus the columns built here, plus the
three identifiers (for the current global model, 157 fields). A value may be `null` — the miner leaves real blanks
and the model was trained with them — but the key must be there. A key that is absent is treated as a caller
mistake and the row is refused, rather than read as an unknown value. `RIFFLE_ALLOW_PARTIAL=1` relaxes this to the
identifiers and the history only, for demos and debugging.

```jsonc
{
  "request_id": "d41f…",          // optional; the x-request-id header is used when absent
  "repo": "facebook/react",       // optional; taken from the first row
  "pr": {
    "repo": "facebook/react", "pr_number": 31422, "head_sha": "9f3c…",
    "created_at": "2026-11-28T09:14:00Z",
    "LA": 120, "LD": 30, "NF": 4, "ND": 2, "EXP": 11,           // the miner's columns
    "semantic_risk_1to5": null,                                 // a real blank: the LLM did not run
    "ah_n": 3, "ah_merged": 2, "rh90_n": 180, "rh_open_now": 42 // … the 23 history features
  }
}
```

### The response

One result per row, in the order sent, with the model that produced them. Field names match the training output,
so a score-log row (ADR 0024) or an evaluation file needs no renaming.

```jsonc
{
  "request_id": "d41f…",
  "model": {"name": "riffle-outcome-facebook-react", "version": "7", "alias": "champion",
            "bundle": "seen_repos", "source": "tenant", "cached": true,
            "extractor_version": "outcome_features@1"},
  "results": [{
    "repo": "facebook/react", "pr_number": 31422, "head_sha": "9f3c…", "scored": true,
    "outcome": {"p_clean": 0.214, "p_rework": 0.307, "p_nowhere": 0.479, "top": "goes_nowhere"},
    "nowhere_reason": {"p_reason_abandoned": 0.41, "…": 0.0},
    "close_reason": {"p_close_reason_abandoned": 0.39, "…": 0.0},
    "labels": {"p_label_merged": 0.521, "p_label_rework": 0.589, "p_label_bad": 0.0071, "…": 0.0},
    "latency_ms": 31.4
  }]
}
```

**Fail open.** A row that cannot be scored comes back as `"scored": false` with an `error` naming what was wrong,
still inside a 200, so the PR reaches the queue unranked. Only a request that reached no model at all is a 503 for
the caller to retry.

### Which model scores a repo

A repo on a paid plan has its own registered model — the global model recalibrated on that repo and retrained as
its outcomes mature — with `@champion` on the version in service. Everything else falls back to the global model.

1. `models:/riffle-outcome-{owner}-{repo}@champion`, if that model and alias exist.
2. Otherwise `models:/riffle-outcome-setup-g@champion`.

Versions are immutable, so each one is downloaded once into `RIFFLE_MODEL_CACHE` and reused across restarts when
the cache is a volume. Which version the alias points at is looked up again every `RIFFLE_CHAMPION_TTL` seconds,
and at once on `POST /reload`. A tenant model is scored with its `seen_repos` bundle and the global model with
`new_repos`, whose calibration was fitted on repos it had not seen; `RIFFLE_BUNDLE` overrides, and a version
holding a single bundle is used as it is.

### Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `MLFLOW_TRACKING_URI` | — | The registry. Required. |
| `RIFFLE_MODEL_TEMPLATE` | `riffle-outcome-{owner}-{repo}` | Per-repo model name |
| `RIFFLE_GLOBAL_MODEL` | `riffle-outcome-setup-g` | Fallback model |
| `RIFFLE_MODEL_ALIAS` | `champion` | Which version serves |
| `RIFFLE_MODEL_CACHE` | `/var/cache/riffle/models` | Downloaded versions |
| `RIFFLE_BUNDLE` | — | Force `seen_repos` or `new_repos` |
| `RIFFLE_CHAMPION_TTL` | `300` | Seconds between alias lookups |
| `RIFFLE_ALLOW_PARTIAL` | — | Accept rows missing the miner's columns (demos only) |
| `RIFFLE_WORKERS` | `2` | uvicorn workers (image only) |

### Container

```bash
docker build -f infra/docker/outcome-inference/Dockerfile -t riffle-scorer .
docker run --rm -p 8080:8080 -v riffle-models:/var/cache/riffle/models \
  -e MLFLOW_TRACKING_URI=http://host.docker.internal:5000 riffle-scorer
```

### Tests

```bash
python -m pytest services/scorer/tests -q
```

`tests/test_parity.py` is skipped unless `RIFFLE_MODELS`, `RIFFLE_DATA` and `RIFFLE_PARITY_PREDICTIONS` are set: it
scores PRs the notebook already scored and fails if any probability differs by more than 1e-6, which is what keeps
`bundle.py` and `pipeline.ipynb` from drifting apart.
