"""Every Python service carries its own copy of errortracking.py (each image
builds from its own directory, so the module cannot be shared). The copies
must stay byte-identical: change one, copy it to all."""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

EXPECTED = {
    "services/app-github/app_github/errortracking.py",
    "services/explainer/explainer/errortracking.py",
    "services/outcome-labeler/outcome_labeler/errortracking.py",
    "services/pr-miner/pr_miner/errortracking.py",
    "services/scorelog-writer/scorelog_writer/errortracking.py",
    "services/scorer/scorer/errortracking.py",
    "services/trainer/riffle_trainer/errortracking.py",
}


def test_every_copy_is_listed():
    found = {p.relative_to(ROOT).as_posix() for p in ROOT.glob("services/*/*/errortracking.py")}
    assert found == EXPECTED


def test_copies_are_byte_identical():
    contents = {path: (ROOT / path).read_bytes() for path in sorted(EXPECTED)}
    reference_path, reference = next(iter(contents.items()))
    differ = [path for path, data in contents.items() if data != reference]
    assert not differ, f"differ from {reference_path}: {differ}"
