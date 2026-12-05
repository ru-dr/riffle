import io
import json
import sys

import tfplan_summary


def plan(*changes):
    return {"resource_changes": [{"address": a, "change": {"actions": acts}} for a, acts in changes]}


def test_counts_and_risky_resources():
    counts, risky = tfplan_summary.summarise(plan(
        ("google_a.one", ["create"]),
        ("google_a.two", ["create"]),
        ("google_b.x", ["update"]),
        ("google_c.y", ["delete", "create"]),
        ("google_d.z", ["create", "delete"]),
        ("google_e.w", ["delete"]),
        ("data.google_f.v", ["read"]),
        ("google_g.u", ["no-op"]),
    ))
    assert counts == {"create": 2, "update": 1, "replace": 2, "delete": 1}
    assert risky == ["replace google_c.y", "replace google_d.z", "delete google_e.w"]


def run_main(monkeypatch, capsys, data):
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(data)))
    rc = tfplan_summary.main()
    return rc, capsys.readouterr().out


def test_exit_code_3_when_nothing_changes(monkeypatch, capsys):
    rc, out = run_main(monkeypatch, capsys, plan(("google_g.u", ["no-op"])))
    assert rc == 3
    assert out.startswith("0 to create, 0 to update, 0 to replace, 0 to destroy")


def test_never_prints_values(monkeypatch, capsys):
    data = plan(("google_secret_manager_secret_version.x", ["delete", "create"]))
    data["resource_changes"][0]["change"]["after"] = {"secret_data": "hunter2"}
    rc, out = run_main(monkeypatch, capsys, data)
    assert rc == 0
    assert "hunter2" not in out
    assert "replace google_secret_manager_secret_version.x" in out
