"""`python -m pr_miner backfill` as the CronJob runs it: a subprocess, so the module is __main__ (in-process tests
import pr_miner.__main__ by name and would miss a second import of it)."""
import os
import subprocess
import sys

from conftest import HERE, MINER


def test_backfill_entry_point_starts():
    env = {k: v for k, v in os.environ.items() if k not in ("RIFFLE_DB_DSN", "PUBSUB_PROJECT_ID")}
    env["PYTHONPATH"] = os.pathsep.join([str(HERE.parent), str(MINER)])
    p = subprocess.run([sys.executable, "-m", "pr_miner", "backfill"], cwd=HERE.parent, env=env,
                       capture_output=True, text=True, timeout=120)
    assert "DuplicateTimeseries" not in p.stderr
    assert "RIFFLE_DB_DSN" in p.stderr          # it got as far as reading its settings


def test_purge_entry_point_starts():
    env = {k: v for k, v in os.environ.items() if k not in ("RIFFLE_DB_DSN", "BUCKET_SCORE_LOG", "BUCKET_SNAPSHOTS",
                                                            "MLFLOW_TRACKING_URI")}
    env["PYTHONPATH"] = os.pathsep.join([str(HERE.parent), str(MINER)])
    p = subprocess.run([sys.executable, "-m", "pr_miner", "purge", "--apply"], cwd=HERE.parent, env=env,
                       capture_output=True, text=True, timeout=120)
    assert p.returncode != 0 and "--apply needs" in p.stderr      # refuses to delete without every store
