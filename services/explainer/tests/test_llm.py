"""The Claude call: what it is given, what it may return, and every way it fails to a missing summary (ADR 0020)."""
import anthropic

from conftest import fake_client
from explainer import llm

FACTS = {"title": "Fix rounding in invoices", "changed_files": 3, "additions": 40, "deletions": 7,
         "diff": "billing/round.py (modified, +40 -7)\n--- billing/round.py\n@@ -1 +1 @@"}
GOOD = {"summary": "The author's earlier PRs here landed clean only 25% of the time, which lowered its rank. "
                   "It changes 3 files.", "checklist": ["Check the rounding mode in billing/round.py"]}


def test_a_grounded_answer_is_kept(record):
    client, msgs = fake_client(answer=GOOD)
    out = llm.Claude(client=client).summarise(record, FACTS)
    assert out.summary.startswith("The author's") and out.checklist == GOOD["checklist"]
    assert out.model == "claude-sonnet-5-5"
    kw = msgs.calls[0]
    assert kw["model"] == "claude-sonnet-5-5" and kw["fallbacks"] == "default"
    assert kw["output_config"]["format"]["type"] == "json_schema"
    assert "temperature" not in kw and "thinking" not in kw          # Sonnet 5.5: adaptive by default, effort low
    sent = kw["messages"][0]["content"]
    assert "25%" in sent and "<diff>" in sent and "Fix rounding in invoices" in sent


def test_the_model_is_configurable(record):
    client, msgs = fake_client(answer=GOOD)
    assert llm.Claude(model="claude-opus-5-5", client=client).summarise(record, FACTS).model == "claude-opus-5-5"


def test_a_number_not_in_the_input_drops_the_summary(record):
    client, _ = fake_client(answer={"summary": "This PR has an 80% chance to land.", "checklist": []})
    assert llm.Claude(client=client).summarise(record, FACTS) is None


def test_refusals_cut_offs_and_bad_json_give_no_summary(record):
    for kw in ({"answer": GOOD, "stop_reason": "refusal"}, {"answer": GOOD, "stop_reason": "max_tokens"},
               {"answer": "not json"}, {"answer": {"summary": ""}}):
        client, _ = fake_client(**kw)
        assert llm.Claude(client=client).summarise(record, FACTS) is None


def test_api_errors_give_no_summary(record):
    err = anthropic.APIConnectionError(message="down", request=None)
    client, _ = fake_client(error=err)
    assert llm.Claude(client=client).summarise(record, None) is None


def test_without_github_the_reasons_alone_are_sent(record):
    text = llm.prompt(record, None)
    assert "not available" in text and "<diff>" not in text


def test_numbers_check():
    assert llm.numbers_grounded("3 files, 25%", "Files changed: 3 ... 25% ...")
    assert llm.numbers_grounded("1,200 lines", "lines added: 1200")
    assert llm.numbers_grounded("0.50", "rate 0.5")
    assert not llm.numbers_grounded("about 4 files", "Files changed: 3")
    assert llm.numbers_grounded("riffle-outcome-setup-g", "x")      # digits inside words are not numbers
