"""infra/setup/setup-legacy.sh (the bash wizard) without a cloud: syntax, help, and a full --dry-run from the example answers."""
import os
import subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
SETUP = os.path.join(ROOT, "infra", "setup", "setup-legacy.sh")
EXAMPLE = os.path.join(ROOT, "infra", "setup", "answers.example.env")


def run(tmp_path, *args):
    env = dict(os.environ, RIFFLE_DIR=str(tmp_path / "riffle"), NO_COLOR="1")
    return subprocess.run(["bash", SETUP, *args], cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                          capture_output=True, text=True, timeout=120)


def git_status():
    return subprocess.run(["git", "status", "--porcelain", "--ignored"], cwd=ROOT, capture_output=True,
                          text=True).stdout


def test_syntax():
    subprocess.run(["bash", "-n", SETUP], check=True)


def test_help(tmp_path):
    r = run(tmp_path, "--help")
    assert r.returncode == 0
    assert "--answers FILE" in r.stdout and "status" in r.stdout


def test_cloud_dry_run_changes_nothing(tmp_path):
    before = git_status()
    r = run(tmp_path, "cloud", "--dry-run", "--answers", EXAMPLE)
    assert r.returncode == 0, r.stdout + r.stderr
    out = r.stdout
    for expected in (
        "gcloud services enable",
        "gcloud storage buckets create gs://your-gcp-project-riffle-tfstate",
        "terraform -chdir=infra/terraform/envs/platform apply -input=false tfplan",
        "github_app.py create",
        "gcloud secrets versions add riffle-prod-github-app-private-key",
        "gh variable set GCP_IMAGE_REGISTRY",
        "gh workflow run images.yml",
        "infra/configure.sh",
        "terraform -chdir=infra/terraform/envs/bootstrap apply -input=false tfplan",
        "[16/16] Health check",
    ):
        assert expected in out, expected
    assert git_status() == before
    assert not (tmp_path / "riffle").exists()


def test_missing_answers_are_listed(tmp_path):
    bad = tmp_path / "bad.env"
    bad.write_text("GCP_PROJECT='Bad_Project'\nENVIRONMENT='qa'\nLLM_ENABLED='yes'\n")
    r = run(tmp_path, "cloud", "--dry-run", "--answers", str(bad))
    assert r.returncode == 1
    assert "GCP_PROJECT" in r.stderr and "ENVIRONMENT" in r.stderr and "LLM_API_KEY" in r.stderr


def test_secrets_never_printed(tmp_path):
    answers = tmp_path / "a.env"
    text = open(EXAMPLE).read().replace("LLM_ENABLED='no'", "LLM_ENABLED='yes'").replace(
        "LLM_API_KEY=''", "LLM_API_KEY='sk-do-not-print'")
    answers.write_text(text)
    r = run(tmp_path, "cloud", "--dry-run", "--answers", str(answers))
    assert r.returncode == 0, r.stdout + r.stderr
    assert "sk-do-not-print" not in r.stdout + r.stderr
    assert "(set, hidden)" in r.stdout


def test_local_dry_run(tmp_path):
    r = run(tmp_path, "local", "--dry-run", "--answers", EXAMPLE)
    assert r.returncode == 0, r.stdout + r.stderr
    assert "make bootstrap" in r.stdout and "make seed" in r.stdout
