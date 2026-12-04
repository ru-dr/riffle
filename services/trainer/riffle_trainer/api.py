"""
api.py - the trainer's HTTP shell.

    uvicorn riffle_trainer.api:app --host 0.0.0.0 --port 8081

  POST /train       {"scope": "global"|"repo", "repo": "owner/name", "tenant_id": "48213", "rows": 50000, "seeds": 3} -> a job id
  GET  /jobs        the recent runs
  GET  /jobs/{id}   one run: its state, its steps, and what it registered
  GET  /health      the database and the registry
  GET  /metrics     Prometheus text

Training takes minutes, so /train answers at once and the run goes on in the background; one runs at a time.
"""
from __future__ import annotations

from fastapi import FastAPI
from fastapi.responses import JSONResponse, PlainTextResponse
from pydantic import BaseModel, Field

from .jobs import GLOBAL, REPO, Trainer

app = FastAPI(title="riffle trainer", version="1")
trainer = Trainer()
METRICS = {"submitted": 0, "done": 0, "failed": 0}


class TrainRequest(BaseModel):
    """How many of the latest PRs to train on, and what to train."""
    rows: int = Field(gt=0, le=5_000_000)
    scope: str = GLOBAL
    repo: str | None = None
    tenant_id: str | None = None        # required for scope "repo": the installation whose rows it trains on
    seeds: int = Field(default=3, ge=1, le=10)
    model: str | None = None            # override the registered model name
    calibration: str = "none"           # extra calibration: none, isotonic or platt (ADR 0037)


@app.post("/train")
def start(body: TrainRequest):
    try:
        job = trainer.submit(body.scope, body.rows, repo=body.repo, seeds=body.seeds, model=body.model,
                             tenant_id=body.tenant_id, calibration=body.calibration)
    except ValueError as err:
        return JSONResponse({"error": str(err)}, status_code=422)
    METRICS["submitted"] += 1
    return JSONResponse({"job": job.id, "state": job.state, "queued_behind": trainer.busy(),
                         "follow": f"/jobs/{job.id}"}, status_code=202)


@app.get("/jobs")
def jobs(n: int = 20):
    return {"busy": trainer.busy(), "jobs": trainer.recent(n)}


@app.get("/jobs/{job_id}")
def job(job_id: str):
    found = trainer.get(job_id)
    if found is None:
        return JSONResponse({"error": f"no job {job_id}"}, status_code=404)
    return found.as_dict()


@app.get("/health")
def health():
    out = {"database": {"table": trainer.db.table, "configured": bool(trainer.db.dsn),
                        "history_days": trainer.db.history_days},
           "registry": {"uri": trainer.registry.tracking_uri, "experiment": trainer.registry.experiment,
                        "global_model": trainer.registry.global_model},
           "busy": trainer.busy(), "scopes": [GLOBAL, REPO] if trainer.allow_global else [REPO]}
    ok = bool(trainer.db.dsn) and bool(trainer.registry.tracking_uri)
    out["status"] = "ok" if ok else "degraded"
    return JSONResponse(out, status_code=200 if ok else 503)


@app.get("/metrics", response_class=PlainTextResponse)
def metrics():
    recent = trainer.recent(50)
    done = sum(1 for j in recent if j["state"] == "done")
    failed = sum(1 for j in recent if j["state"] == "failed")
    return "\n".join([
        "# HELP riffle_trainer_jobs_total Training jobs by state (recent history).",
        "# TYPE riffle_trainer_jobs_total counter",
        f'riffle_trainer_jobs_total{{state="done"}} {done}',
        f'riffle_trainer_jobs_total{{state="failed"}} {failed}',
        f"riffle_trainer_jobs_submitted_total {METRICS['submitted']}",
        "# HELP riffle_trainer_busy Whether a job is running now.",
        "# TYPE riffle_trainer_busy gauge",
        f"riffle_trainer_busy {int(trainer.busy())}",
    ]) + "\n"
