#!/usr/bin/env python3
"""GitHub App helper for setup.sh. Standard library only (plus the openssl binary for signing).

  github_app.py manifest    --base-url URL --name NAME [--port N]          print the App manifest
  github_app.py create      --base-url URL --name NAME --out-dir DIR [--org ORG] [--port N] [--no-browser]
  github_app.py hook-config --app-id ID --key-file PEM --url URL --secret-file FILE

`create` runs the GitHub App Manifest flow: it serves a page on localhost that posts the manifest to GitHub,
receives the one-time code on /callback, converts it into the App's credentials and writes them to
DIR/github-app.env and DIR/github-app.pem (mode 0600). `hook-config` points the App's webhook at URL with the
secret in FILE (the one Terraform generated), signed in as the App with a JWT. Secrets are never printed.
"""
import argparse
import base64
import html
import json
import os
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, HTTPServer

API = "https://api.github.com"
WEB = "https://github.com"

# What the services need (services/app/README.md, services/app-github/README.md, services/intake).
PERMISSIONS = {
    "pull_requests": "write",  # write: the optional PR comment (app-github)
    "contents": "read",
    "statuses": "read",
    "metadata": "read",
    "checks": "write",
    "members": "read",  # organisation permission: the dashboard's settings admin check
}
# installation and installation_repositories are delivered to every App without subscribing.
EVENTS = ["pull_request", "push", "check_suite"]


def build_manifest(base_url, name, port):
    """The manifest for an App served at base_url (scheme://host, no /app suffix)."""
    base = base_url.rstrip("/")
    app = base + "/app"
    return {
        "name": name,
        "url": app,
        "description": "Ranks pull requests by learned risk. Self-hosted; it never merges, approves or hides a PR.",
        "hook_attributes": {"url": base + "/webhook", "active": True},
        "redirect_url": "http://localhost:%d/callback" % port,
        "callback_urls": [app + "/auth/callback"],
        "setup_url": app + "/setup",
        "setup_on_update": True,
        "request_oauth_on_install": False,
        "public": False,
        "default_permissions": dict(PERMISSIONS),
        "default_events": list(EVENTS),
    }


def new_app_url(org, state):
    path = "/organizations/%s/settings/apps/new" % urllib.parse.quote(org) if org else "/settings/apps/new"
    return WEB + path + "?state=" + urllib.parse.quote(state)


def form_page(manifest, org, state):
    action = html.escape(new_app_url(org, state), quote=True)
    value = html.escape(json.dumps(manifest), quote=True)
    return (
        "<!doctype html><meta charset=utf-8><title>Create the Riffle GitHub App</title>"
        "<body style='font-family:sans-serif;margin:3em'><p>Sending you to GitHub to create the App...</p>"
        "<form id=f method=post action=\"%s\"><input type=hidden name=manifest value=\"%s\">"
        "<button>Continue to GitHub</button></form><script>document.getElementById('f').submit()</script>"
        % (action, value)
    )


def convert(code, api=API, urlopen=urllib.request.urlopen):
    """Exchange the manifest code for the App's id, slug, client id and secret, webhook secret and key."""
    req = urllib.request.Request(
        "%s/app-manifests/%s/conversions" % (api, urllib.parse.quote(code, safe="")),
        method="POST",
        data=b"",
        headers={"Accept": "application/vnd.github+json", "User-Agent": "riffle-setup"},
    )
    with urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode())


def _write_private(path, text):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.chmod(path, 0o600)


def write_outputs(app, out_dir):
    """Write github-app.env and github-app.pem (0600). Returns the env file's path."""
    os.makedirs(out_dir, mode=0o700, exist_ok=True)
    pem = os.path.join(os.path.abspath(out_dir), "github-app.pem")
    _write_private(pem, app["pem"])
    values = {
        "GITHUB_APP_ID": str(app["id"]),
        "GITHUB_APP_SLUG": app["slug"],
        "GITHUB_CLIENT_ID": app["client_id"],
        "GITHUB_CLIENT_SECRET": app["client_secret"],
        "GITHUB_APP_PRIVATE_KEY_FILE": pem,
        "GITHUB_APP_HTML_URL": app.get("html_url") or "",
    }
    for k, v in values.items():
        if "'" in v or "\n" in v:
            raise ValueError("unexpected character in " + k)
    env = os.path.join(out_dir, "github-app.env")
    _write_private(env, "".join("%s='%s'\n" % kv for kv in values.items()))
    return env


def create(base_url, name, out_dir, org=None, port=8765, open_browser=True, api=API, timeout=900):
    state = secrets.token_urlsafe(24)
    manifest = build_manifest(base_url, name, port)
    result = {}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _send(self, status, body):
            data = body.encode()
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            url = urllib.parse.urlparse(self.path)
            if url.path == "/":
                return self._send(200, form_page(manifest, org, state))
            if url.path != "/callback":
                return self._send(404, "not found")
            q = urllib.parse.parse_qs(url.query)
            if q.get("state", [""])[0] != state or not q.get("code"):
                return self._send(400, "Unexpected callback (state mismatch). Return to the terminal.")
            try:
                result["env"] = write_outputs(convert(q["code"][0], api), out_dir)
            except Exception as e:  # reported in the terminal; never echo the response body
                result["error"] = "conversion failed: %s" % type(e).__name__
                return self._send(500, "Creating the App failed. Return to the terminal.")
            self._send(200, "<p style='font-family:sans-serif'>The App is created. Return to the terminal.</p>")

    try:
        server = HTTPServer(("127.0.0.1", port), Handler)
    except OSError as e:
        print("cannot listen on localhost:%d (%s); choose another MANIFEST_PORT" % (port, e.strerror), file=sys.stderr)
        return 1
    server.timeout = 5
    start = "http://localhost:%d/" % port
    print("Open %s in a browser signed in to GitHub, then confirm on GitHub." % start, flush=True)
    if open_browser:
        webbrowser.open(start)
    deadline = time.monotonic() + timeout
    while "env" not in result and "error" not in result:
        if time.monotonic() > deadline:
            result["error"] = "no answer from GitHub within %d minutes" % (timeout // 60)
            break
        server.handle_request()
    server.server_close()
    if "error" in result:
        print(result["error"], file=sys.stderr)
        return 1
    print("App credentials written to " + result["env"])
    return 0


def _b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def make_jwt(app_id, key_file, now=None, sign=None):
    """An App JWT (RS256, 9 minutes). sign(bytes) -> signature; default uses the openssl binary."""
    now = int(time.time() if now is None else now)
    header = _b64url(json.dumps({"alg": "RS256", "typ": "JWT"}, separators=(",", ":")).encode())
    claims = {"iat": now - 60, "exp": now + 540, "iss": str(app_id)}
    payload = _b64url(json.dumps(claims, separators=(",", ":")).encode())
    signing_input = (header + "." + payload).encode()
    if sign is None:
        def sign(data):
            return subprocess.run(
                ["openssl", "dgst", "-sha256", "-sign", key_file],
                input=data, stdout=subprocess.PIPE, check=True,
            ).stdout
    return header + "." + payload + "." + _b64url(sign(signing_input))


def hook_config(app_id, key_file, url, secret, api=API, urlopen=urllib.request.urlopen, sign=None):
    """PATCH /app/hook/config: webhook URL, JSON payloads, and the shared secret."""
    body = json.dumps({"url": url, "content_type": "json", "secret": secret, "insecure_ssl": "0"}).encode()
    req = urllib.request.Request(
        api + "/app/hook/config",
        method="PATCH",
        data=body,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": "Bearer " + make_jwt(app_id, key_file, sign=sign),
            "Content-Type": "application/json",
            "User-Agent": "riffle-setup",
        },
    )
    with urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode()).get("url")


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("manifest", "create"):
        s = sub.add_parser(name)
        s.add_argument("--base-url", required=True, help="scheme://host the load balancer answers on")
        s.add_argument("--name", required=True, help="App name (unique on GitHub)")
        s.add_argument("--port", type=int, default=8765)
        if name == "create":
            s.add_argument("--out-dir", required=True)
            s.add_argument("--org", default="", help="organisation that owns the App; empty: your account")
            s.add_argument("--no-browser", action="store_true")
    h = sub.add_parser("hook-config")
    h.add_argument("--app-id", required=True)
    h.add_argument("--key-file", required=True)
    h.add_argument("--url", required=True)
    h.add_argument("--secret-file", required=True)
    h.add_argument("--api", default=os.environ.get("GITHUB_API_URL", API))
    a = p.parse_args(argv)

    if a.cmd == "manifest":
        print(json.dumps(build_manifest(a.base_url, a.name, a.port), indent=2))
        return 0
    if a.cmd == "create":
        return create(a.base_url, a.name, a.out_dir, a.org or None, a.port, not a.no_browser)
    with open(a.secret_file) as f:
        secret = f.read().strip()
    try:
        url = hook_config(a.app_id, a.key_file, a.url, secret, api=a.api)
    except urllib.error.HTTPError as e:  # the body names the problem; it never contains the secret
        print("GitHub answered %d to PATCH /app/hook/config: %s" % (e.code, e.read().decode(errors="replace")[:300]),
              file=sys.stderr)
        return 1
    print("webhook now points at " + url)
    return 0


if __name__ == "__main__":
    sys.exit(main())
