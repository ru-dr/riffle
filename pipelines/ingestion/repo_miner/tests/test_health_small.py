"""health: the JSON is written atomically."""
from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import health  # noqa: E402


def test_health_json_leaves_no_tmp(tmp_path):
    health.report([{"label_merged": True}], "o/r", str(tmp_path))
    assert sorted(os.listdir(tmp_path)) == ["o_r.json"]
