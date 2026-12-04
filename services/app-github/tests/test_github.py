import base64
import json
import logging

import pytest
from conftest import APP_ID

from app_github.github import GitHubError, RateLimited, app_jwt

TENANT = "48213"


def _unb64(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def test_jwt_is_rs256_signed_by_the_app_key_and_short_lived(private_key):
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import padding
    key, pem = private_key
    token = app_jwt(APP_ID, pem, now=1_800_000_000)
    h, p, s = token.split(".")
    assert json.loads(_unb64(h)) == {"alg": "RS256", "typ": "JWT"}
    claims = json.loads(_unb64(p))
    assert claims["iss"] == APP_ID
    assert claims["iat"] == 1_800_000_000 - 60 and claims["exp"] - claims["iat"] == 600   # GitHub's maximum
    key.public_key().verify(_unb64(s), f"{h}.{p}".encode(), padding.PKCS1v15(), hashes.SHA256())


def test_installation_token_is_cached_until_near_expiry(app, fake, clock):
    app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)
    app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)
    assert fake.tokens_issued == 1
    clock.t += 3600 - 299          # inside the last five minutes: a new one
    app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)
    assert fake.tokens_issued == 2
    assert fake.calls[-1][2]["Authorization"] == "token ghs_secret2"


def test_a_revoked_token_is_replaced_once(app, fake):
    app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)
    fake.revoked.add("ghs_secret1")
    app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)
    assert fake.tokens_issued == 2


def test_short_rate_limit_is_slept_then_retried(app, fake, clock):
    app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)   # token first
    fake.fail.append((429, {"retry-after": "3"}, {"message": "secondary rate limit"}))
    out = app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)
    assert out["total_count"] == 0
    assert clock.slept == [3.0]


def test_long_rate_limit_blocks_the_installation_without_calling_github(app, fake, clock):
    app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)
    fake.fail.append((403, {"x-ratelimit-remaining": "0", "x-ratelimit-reset": str(int(clock.t + 900))},
                      {"message": "API rate limit exceeded"}))
    with pytest.raises(RateLimited) as e:
        app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)
    assert e.value.wait_seconds == pytest.approx(900)
    n = len(fake.calls)
    with pytest.raises(RateLimited):
        app.request("POST", "/repos/a/b/check-runs", TENANT, {"name": "Riffle"})
    assert len(fake.calls) == n            # blocked locally
    clock.t += 901
    app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)
    assert len(fake.calls) == n + 1


def test_repeated_short_limits_give_up_to_the_queue(app, fake):
    app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)
    fake.fail.extend([(429, {"retry-after": "2"}, {})] * 10)
    with pytest.raises(RateLimited):
        app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)


def test_permission_403_is_final_and_5xx_is_retryable(app, fake):
    app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)
    fake.fail.append((403, {}, {"message": "Resource not accessible by integration"}))
    with pytest.raises(GitHubError) as e:
        app.request("POST", "/repos/a/b/check-runs", TENANT, {"name": "Riffle"})
    assert e.value.status == 403 and not e.value.retry
    fake.fail.append((502, {}, {"message": "Bad gateway"}))
    with pytest.raises(GitHubError) as e:
        app.request("POST", "/repos/a/b/check-runs", TENANT, {"name": "Riffle"})
    assert e.value.retry


def test_network_errors_are_retryable(private_key, clock):
    from app_github.github import GitHubApp

    def down(*_):
        raise ConnectionResetError("reset")
    app = GitHubApp(APP_ID, private_key[1], transport=down, clock=clock, sleep=clock.sleep)
    with pytest.raises(GitHubError) as e:
        app.request("GET", "/x", TENANT)
    assert e.value.retry


def test_tokens_and_keys_never_reach_logs_or_errors(app, fake, private_key, caplog):
    caplog.set_level(logging.DEBUG)
    app.request("GET", "/repos/a/b/commits/abc/check-runs?check_name=Riffle&app_id=1", TENANT)
    fake.fail.append((429, {"retry-after": "1"}, {}))
    fake.fail.append((422, {}, {"message": "Validation failed"}))
    with pytest.raises(GitHubError) as e:
        app.request("POST", "/repos/a/b/check-runs", TENANT, {"name": "Riffle"})
    text = caplog.text + str(e.value) + repr(e.value)
    assert "ghs_secret" not in text and "PRIVATE KEY" not in text and "Bearer" not in text


def test_missing_credentials_refuse_to_start():
    from app_github.github import GitHubApp
    with pytest.raises(ValueError):
        GitHubApp("", "")
