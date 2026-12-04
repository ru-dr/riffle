import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from pr_miner.github_app import GitHubApp, GitHubError
from pr_miner.workspace import auth_header


@pytest.fixture(scope="module")
def key():
    k = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = k.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                          serialization.NoEncryption()).decode()
    return pem, k.public_key()


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


def test_the_app_jwt_is_rs256_with_the_app_id(key):
    pem, pub = key
    app = GitHubApp("12345", pem, request=None, clock=Clock(1_700_000_000))
    claims = jwt.decode(app.app_jwt(), pub, algorithms=["RS256"], options={"verify_exp": False})
    assert claims["iss"] == "12345" and claims["exp"] - claims["iat"] <= 600


def test_installation_tokens_are_kept_until_five_minutes_before_expiry(key):
    pem, _ = key
    calls = []

    def request(method, url, headers, timeout=30):
        calls.append((method, url))
        return 201, {"token": f"t{len(calls)}", "expires_at": "2023-11-14T23:13:20Z"}, {}   # t0 + 1 h
    clock = Clock(1_700_000_000)                        # one hour before expiry
    app = GitHubApp("1", pem, request=request, clock=clock)
    assert app.installation_token("42") == "t1"
    assert calls == [("POST", "https://api.github.com/app/installations/42/access_tokens")]
    clock.t += 3000                                     # 10 minutes left: kept
    assert app.installation_token("42") == "t1"
    clock.t += 400                                      # under 5 minutes left: a new one
    assert app.installation_token("42") == "t2"


def test_a_refused_token_raises_with_its_status(key):
    pem, _ = key
    app = GitHubApp("1", pem, request=lambda *a, **k: (404, {"message": "Not Found"}, {}))
    with pytest.raises(GitHubError) as e:
        app.installation_token("42")
    assert e.value.status == 404


def test_open_prs_gives_up_past_the_limit(key):
    pem, _ = key
    pages = {1: [{"number": i} for i in range(100)], 2: [{"number": 100 + i} for i in range(30)]}

    def request(method, url, headers, timeout=30):
        page = int(url.rsplit("page=", 1)[1])
        return 200, pages[page], {}
    app = GitHubApp("1", pem, request=request)
    assert len(app.open_prs("t", "o/r", 200)) == 130
    assert app.open_prs("t", "o/r", 120) is None


def test_the_git_auth_header_never_holds_the_token_in_clear():
    h = auth_header("ghs_secret")
    assert h.startswith("AUTHORIZATION: basic ") and "ghs_secret" not in h


def test_missing_app_settings_fail_at_start():
    with pytest.raises(ValueError):
        GitHubApp("", "")
