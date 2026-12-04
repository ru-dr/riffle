"""What of a PR may reach the LLM: excluded paths dropped, secrets redacted, the diff capped."""
from explainer import github


def test_excluded_paths_are_left_out_whole():
    assert github.excluded(".env") and github.excluded("config/.env.prod") and github.excluded("certs/server.pem")
    assert github.excluded("deploy/app.key") and github.excluded("k8s/db-secret.yaml")
    assert not github.excluded("src/keyboard.py") and not github.excluded("README.md")
    out = github.diff_summary([{"filename": "config/.env", "status": "modified", "patch": "+DB=x"},
                               {"filename": "app.py", "status": "modified", "additions": 1, "patch": "+x = 1"}])
    assert "config/.env: left out" in out and "+DB=x" not in out and "+x = 1" in out


def test_secrets_are_redacted():
    patch = '+API_KEY = "abc123"\n+token: ghp_' + "a" * 36 + "\n+-----BEGIN RSA PRIVATE KEY-----\n+plain = 1"
    out = github.redact(patch)
    assert "abc123" not in out and "ghp_" not in out and "BEGIN RSA" not in out and "+plain = 1" in out


def test_the_diff_is_capped_and_says_so():
    files = [{"filename": f"f{i}.py", "status": "added", "patch": "+" + "x" * 100} for i in range(10)]
    out = github.diff_summary(files, max_chars=350)
    assert out.count("--- f") == 3 and "cut" in out
    assert "f9.py (added" in out                                 # every file is still listed


class FakeGitHub:
    def __init__(self):
        self.calls = []

    def __call__(self, method, url, headers, timeout=15):
        self.calls.append((method, url))
        if url.endswith("/access_tokens"):
            return 201, {"token": "t-1", "expires_at": "2099-01-01T00:00:00Z"}
        if url.endswith("/pulls/42"):
            return 200, {"title": "Fix rounding", "changed_files": 1, "additions": 2, "deletions": 1}
        if "/pulls/42/files" in url:
            return 200, [{"filename": "a.py", "status": "modified", "additions": 2, "deletions": 1, "patch": "+y"}]
        return 404, None


def test_pr_facts_read_as_the_app(monkeypatch):
    fake = FakeGitHub()
    app = github.GitHubApp("1", "key", request=fake)
    monkeypatch.setattr(app, "app_jwt", lambda: "jwt")
    facts = app.pr_facts("48213", "acme-corp/payments", 42)
    assert facts["title"] == "Fix rounding" and facts["changed_files"] == 1 and "a.py" in facts["diff"]
    app.pr_facts("48213", "acme-corp/payments", 42)
    assert sum(u.endswith("/access_tokens") for _, u in fake.calls) == 1      # the token is reused
