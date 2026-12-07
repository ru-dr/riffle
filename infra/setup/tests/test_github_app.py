"""github_app.py: the manifest, the code exchange and the webhook update, with GitHub mocked."""
import io
import json
import os
import stat
import urllib.parse

import github_app


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def recorder(body):
    calls = []

    def urlopen(req, timeout=None):
        calls.append(req)
        return FakeResponse(json.dumps(body).encode())

    return calls, urlopen


def test_manifest_matches_what_the_services_need():
    m = github_app.build_manifest("http://203.0.113.10/", "riffle-test", 8765)
    assert m["name"] == "riffle-test"
    assert m["url"] == "http://203.0.113.10/app"
    assert m["hook_attributes"] == {"url": "http://203.0.113.10/webhook", "active": True}
    assert m["redirect_url"] == "http://localhost:8765/callback"
    assert m["callback_urls"] == ["http://203.0.113.10/app/auth/callback"]
    assert m["setup_url"] == "http://203.0.113.10/app/setup"
    assert m["public"] is False
    assert m["default_permissions"] == {
        "pull_requests": "write",
        "contents": "read",
        "statuses": "read",
        "metadata": "read",
        "checks": "write",
        "members": "read",
    }
    assert set(m["default_events"]) == {"pull_request", "push", "check_suite"}
    json.dumps(m)  # serialisable as posted


def test_new_app_url_personal_and_organisation():
    assert github_app.new_app_url(None, "s1") == "https://github.com/settings/apps/new?state=s1"
    assert github_app.new_app_url("acme", "s1") == "https://github.com/organizations/acme/settings/apps/new?state=s1"


def test_form_page_posts_the_escaped_manifest():
    m = github_app.build_manifest("http://x", "a\"b<c>", 9000)
    page = github_app.form_page(m, None, "st")
    assert 'method=post action="https://github.com/settings/apps/new?state=st"' in page
    assert "a\"b<c>" not in page  # escaped
    assert "document.getElementById('f').submit()" in page


def test_convert_posts_the_code_to_the_conversions_endpoint():
    calls, urlopen = recorder({"id": 1})
    assert github_app.convert("abc/123", api="https://api.example", urlopen=urlopen) == {"id": 1}
    (req,) = calls
    assert req.get_method() == "POST"
    assert req.full_url == "https://api.example/app-manifests/" + urllib.parse.quote("abc/123", safe="") + "/conversions"


def test_write_outputs_is_private_and_parseable(tmp_path):
    app = {
        "id": 42,
        "slug": "riffle-test",
        "client_id": "Iv23li0000",
        "client_secret": "cs-secret",
        "webhook_secret": "wh-secret",
        "pem": "-----BEGIN RSA PRIVATE KEY-----\nxyz\n-----END RSA PRIVATE KEY-----\n",
        "html_url": "https://github.com/apps/riffle-test",
    }
    env = github_app.write_outputs(app, str(tmp_path / "out"))
    pem = tmp_path / "out" / "github-app.pem"
    for p in (env, pem):
        assert stat.S_IMODE(os.stat(p).st_mode) == 0o600
    lines = dict(line.split("=", 1) for line in open(env).read().splitlines())
    assert lines["GITHUB_APP_ID"] == "'42'"
    assert lines["GITHUB_CLIENT_SECRET"] == "'cs-secret'"
    assert lines["GITHUB_APP_PRIVATE_KEY_FILE"] == "'%s'" % pem
    assert "wh-secret" not in open(env).read()  # replaced by Terraform's secret in the webhook step
    assert pem.read_text() == app["pem"]


def test_make_jwt_claims():
    token = github_app.make_jwt(7, "unused.pem", now=1000, sign=lambda data: b"sig")
    header, payload, sig = token.split(".")
    pad = lambda s: s + "=" * (-len(s) % 4)  # noqa: E731
    import base64

    assert json.loads(base64.urlsafe_b64decode(pad(header))) == {"alg": "RS256", "typ": "JWT"}
    assert json.loads(base64.urlsafe_b64decode(pad(payload))) == {"iat": 940, "exp": 1540, "iss": "7"}
    assert base64.urlsafe_b64decode(pad(sig)) == b"sig"


def test_hook_config_patches_url_and_secret():
    calls, urlopen = recorder({"url": "http://203.0.113.10/webhook"})
    url = github_app.hook_config(
        "7", "unused.pem", "http://203.0.113.10/webhook", "s3cret", api="https://api.example", urlopen=urlopen,
        sign=lambda data: b"sig",
    )
    assert url == "http://203.0.113.10/webhook"
    (req,) = calls
    assert req.get_method() == "PATCH"
    assert req.full_url == "https://api.example/app/hook/config"
    assert req.get_header("Authorization").startswith("Bearer ")
    assert json.loads(req.data) == {
        "url": "http://203.0.113.10/webhook", "content_type": "json", "secret": "s3cret", "insecure_ssl": "0",
    }


def test_manifest_command_prints_json(capsys):
    assert github_app.main(["manifest", "--base-url", "http://h", "--name", "n"]) == 0
    assert json.loads(capsys.readouterr().out)["hook_attributes"]["url"] == "http://h/webhook"
