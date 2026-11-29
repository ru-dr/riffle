"""Every contract is a valid draft 2020-12 schema, and the example riffle.yml files validate against org_config.

fixtures/README.md: "Fixtures must validate against contracts/. A fixture that drifts from a schema hides the
break it was meant to catch." Until this test, nothing checked it.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

jsonschema = pytest.importorskip("jsonschema")
yaml = pytest.importorskip("yaml")

ROOT = Path(__file__).resolve().parents[2]
SCHEMAS = sorted((ROOT / "contracts").glob("*.schema.json"))
CONFIGS = sorted((ROOT / "fixtures" / "config").glob("*.riffle.yml"))


@pytest.mark.parametrize("path", SCHEMAS, ids=lambda p: p.name)
def test_each_schema_is_a_valid_draft_2020_12_schema(path):
    jsonschema.Draft202012Validator.check_schema(json.loads(path.read_text(encoding="utf-8")))


def test_there_are_config_fixtures():
    assert CONFIGS, "fixtures/config has no *.riffle.yml"


@pytest.mark.parametrize("path", CONFIGS, ids=lambda p: p.name)
def test_each_config_fixture_validates_against_org_config(path):
    schema = json.loads((ROOT / "contracts" / "org_config.schema.json").read_text(encoding="utf-8"))
    errors = sorted(jsonschema.Draft202012Validator(schema).iter_errors(yaml.safe_load(path.read_text())),
                    key=lambda e: list(e.path))
    assert not errors, "; ".join(f"{e.json_path}: {e.message}" for e in errors[:5])
