"""The repo miner's own label code, imported as it is (pipelines/ingestion/repo_miner): the labels the labeler writes
are the ones the model was trained on, by construction. The image copies those modules to /app/repo_miner
(MINER_DIR); a repo checkout finds them in place.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path


def _miner_dir() -> Path:
    if os.environ.get("MINER_DIR"):
        return Path(os.environ["MINER_DIR"])
    here = Path(__file__).resolve()
    for p in (here.parents[1] / "repo_miner", here.parents[3] / "pipelines" / "ingestion" / "repo_miner"):
        if (p / "labels.py").is_file():
            return p
    raise FileNotFoundError("the repo miner's modules were not found; set MINER_DIR")


# No disk cache for GitHub answers: the root filesystem is read-only and an answer may change (a timeline).
os.environ.setdefault("RIFFLE_NO_API_CACHE", "1")
_dir = str(_miner_dir())
if _dir not in sys.path:
    sys.path.insert(0, _dir)

import config  # noqa: E402
import github_api  # noqa: E402
import labels  # noqa: E402
import merge_labels  # noqa: E402
import version  # noqa: E402

__all__ = ["config", "github_api", "labels", "merge_labels", "version", "settings"]


def settings(token: str | None = None) -> "config.Settings":
    """The miner's defaults (the windows the labels are defined with), with an installation token."""
    return config.Settings(github_token=token, ci_cache_dir=os.environ.get("TMPDIR", "/tmp"))
