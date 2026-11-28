"""
api.py - the HTTP shell around Scorer.

    uvicorn riffle_scorer.api:app --host 0.0.0.0 --port 8080

  POST /inference   one mined feature row, or a list of them, -> the probabilities (see README)
  GET  /features    what a request for a repo must carry, from the model that serves it
  GET  /health      the registry, the alias and what is loaded; 200 when it can serve, 503 when it cannot
  GET  /ready       200 once a model has been resolved at least once
  GET  /metrics     Prometheus text
  POST /reload      drop the loaded bundles and look @champion up again (after a retrain)

The request body is either {"pr": {...}} or {"prs": [...]}, with an optional "repo" and "request_id".
"""
from __future__ import annotations

import time

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, PlainTextResponse
from pydantic import BaseModel, Field

from .registry import ModelNotAvailable
from .service import Scorer

app = FastAPI(title="riffle scorer", version="1")
scorer = Scorer()
METRICS = {"requests": 0, "rows": 0, "scored": 0, "failed": 0, "model_errors": 0, "seconds": 0.0}


class InferenceRequest(BaseModel):
    """Mined feature rows. Extra keys are kept: a row is the miner's columns plus the model's history features."""
    pr: dict | None = None
    prs: list[dict] | None = None
    repo: str | None = None
    request_id: str | None = Field(default=None, max_length=200)

    def rows(self) -> list[dict]:
        if self.prs is not None:
            return list(self.prs)
        return [self.pr] if self.pr is not None else []


@app.post("/inference")
def inference(body: InferenceRequest, request: Request):
    rows = body.rows()
    request_id = body.request_id or request.headers.get("x-request-id")
    if not rows:
        return JSONResponse({"error": "send pr or prs"}, status_code=422)
    t0 = time.perf_counter()
    try:
        out = scorer.score(rows, repo=body.repo, request_id=request_id)
    except ModelNotAvailable as err:
        METRICS["model_errors"] += 1
        return JSONResponse({"request_id": request_id, "error": str(err)}, status_code=503)
    METRICS["requests"] += 1
    METRICS["rows"] += len(rows)
    METRICS["scored"] += sum(1 for r in out["results"] if r and r.get("scored"))
    METRICS["failed"] += sum(1 for r in out["results"] if r and not r.get("scored"))
    METRICS["seconds"] += time.perf_counter() - t0
    return out


@app.get("/features")
def required_fields(repo: str = ""):
    """The fields a row must carry for this repo's model. Without ?repo= it answers for the global model."""
    try:
        return scorer.required_fields(repo)
    except ModelNotAvailable as err:
        return JSONResponse({"error": str(err)}, status_code=503)


@app.get("/health")
def health():
    out = scorer.health()
    return JSONResponse(out, status_code=200 if out["status"] == "ok" else 503)


@app.get("/ready")
def ready():
    loaded = scorer.registry.loaded()
    return JSONResponse({"ready": bool(loaded), "loaded": loaded}, status_code=200 if loaded else 503)


@app.post("/reload")
def reload_models():
    scorer.registry.reload()
    return {"reloaded": True}


@app.get("/metrics", response_class=PlainTextResponse)
def metrics():
    lines = [
        "# HELP riffle_scorer_requests_total Inference requests answered.",
        "# TYPE riffle_scorer_requests_total counter",
        f"riffle_scorer_requests_total {METRICS['requests']}",
        "# HELP riffle_scorer_rows_total PRs received, by outcome of the scoring attempt.",
        "# TYPE riffle_scorer_rows_total counter",
        f'riffle_scorer_rows_total{{result="scored"}} {METRICS["scored"]}',
        f'riffle_scorer_rows_total{{result="failed"}} {METRICS["failed"]}',
        "# HELP riffle_scorer_model_errors_total Requests that reached no model at all.",
        "# TYPE riffle_scorer_model_errors_total counter",
        f"riffle_scorer_model_errors_total {METRICS['model_errors']}",
        "# HELP riffle_scorer_seconds_total Time spent answering inference requests.",
        "# TYPE riffle_scorer_seconds_total counter",
        f"riffle_scorer_seconds_total {METRICS['seconds']:.6f}",
        "# HELP riffle_scorer_models_loaded Bundles held in memory.",
        "# TYPE riffle_scorer_models_loaded gauge",
        f"riffle_scorer_models_loaded {len(scorer.registry.loaded())}",
    ]
    return "\n".join(lines) + "\n"
