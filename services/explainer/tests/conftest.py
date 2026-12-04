import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent))

REASONS = [
    {"feature": "ah_clean_rate", "value": 0.25, "direction": "lowers", "weight": -0.41,
     "text": "Share of the author's earlier PRs here that landed clean: 25% (lowered its rank)"},
    {"feature": "NF", "value": 3.0, "direction": "raises", "weight": 0.12, "text": "Files changed: 3 (raised its rank)"},
]


@pytest.fixture
def record():
    return {"delivery_id": "d-1", "tenant_id": "48213", "repo": "acme-corp/payments", "pr_number": 42,
            "model_version": "riffle-outcome-setup-g/7/new_repos", "reasons": REASONS, "llm_summary": None}


@pytest.fixture
def score_result():
    return json.dumps({"delivery_id": "d-1", "tenant_id": "48213", "repo": "acme-corp/payments", "pr_number": 42,
                       "rank_score": 0.61}).encode()


class FakeMessages:
    def __init__(self, answer=None, stop_reason="end_turn", error=None):
        self.answer, self.stop_reason, self.error, self.calls = answer, stop_reason, error, []

    def create(self, **kw):
        self.calls.append(kw)
        if self.error:
            raise self.error
        text = json.dumps(self.answer) if not isinstance(self.answer, str) else self.answer
        return SimpleNamespace(stop_reason=self.stop_reason, model=kw["model"],
                               content=[SimpleNamespace(type="thinking", thinking=""),
                                        SimpleNamespace(type="text", text=text)])


def fake_client(**kw):
    msgs = FakeMessages(**kw)
    return SimpleNamespace(beta=SimpleNamespace(messages=msgs)), msgs
