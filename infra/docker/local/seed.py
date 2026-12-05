"""Load the fixture tenant into the local stack's Postgres (`make seed`, after `make up`).

    .venv/pipelines/bin/python infra/docker/local/seed.py [--env-file .env]

What it writes, all built from fixtures/ so the seed cannot drift from what the tests use:
  tenants          the fixture installation 48213 (acme-corp), as in fixtures/webhooks/installation.created.json
  repos            that installation's repositories, from the same file
  tenant_settings  fixtures/config/org.riffle.yml with the dashboard's ranking keys, checked against
                   contracts/org_config.schema.json before it is stored
  mined_prs        closed PRs of acme-corp/payments for the tenant and two public-corpus rows (tenant_id null), each a
                   copy of the row in fixtures/pr_features/pull_request.opened.json with its PR number, dates and
                   outcome changed, so the scorer has history for the fixture PR 42
  score_results    four scores of open PRs of acme-corp/payments: three ranked, one unranked (model_unavailable)

It connects as the local admin (POSTGRES_PASSWORD in .env), as "add the row as a database admin" in
services/scorer/README.md. Re-running replaces the fixture tenant and the seeded corpus rows; nothing else is touched.
"""
from __future__ import annotations

import argparse
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import jsonschema
import psycopg
import yaml
from psycopg.types.json import Jsonb

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "fixtures"
CORPUS_REPO = "example-oss/widgets"
MODEL_VERSION = "riffle-outcome-setup-g/1/new_repos"


def read_env(path: Path) -> dict[str, str]:
    """KEY=value lines of a .env file; the process environment wins."""
    env: dict[str, str] = {}
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    env.update({k: v for k, v in os.environ.items() if k in env or k.startswith(("POSTGRES_", "SEED_"))})
    return env


def settings_document() -> dict:
    """org.riffle.yml with the keys the dashboard's Settings page saves (services/app/lib/settings-model.ts)."""
    doc = yaml.safe_load((FIXTURES / "config" / "org.riffle.yml").read_text(encoding="utf-8"))
    doc["schema_version"] = "5.1"
    doc["ranking"] = {"mode": "merge_first"}
    doc["rank_bands"] = {"percentile": {"senior_recommended_top_fraction": 0.05, "review_first_top_fraction": 0.2},
                         "min_scored_prs": 20}
    schema = json.loads((ROOT / "contracts" / "org_config.schema.json").read_text(encoding="utf-8"))
    jsonschema.validate(doc, schema, cls=jsonschema.Draft202012Validator)
    return doc


def mined_rows(now: datetime) -> list[tuple[str | None, dict]]:
    """(tenant_id, row) pairs: closed PRs before the fixture PR, for the tenant and for the public corpus."""
    base = json.loads((FIXTURES / "pr_features" / "pull_request.opened.json").read_text(encoding="utf-8"))["row"]
    outcomes = [("lands_clean", True), ("lands_after_rework", True), ("goes_nowhere", False),
                ("lands_clean", True), ("lands_clean", True), ("goes_nowhere", False)]
    rows = []
    for i, (outcome, merged) in enumerate(outcomes):
        opened = now - timedelta(days=60 - 7 * i)
        closed = opened + timedelta(days=2)
        rows.append(("48213", {**base, "pr_number": 30 + i, "head_sha": f"{0xa000 + i:040x}",
                               "created_at": opened.isoformat(), "closed_at": closed.isoformat(),
                               "merged_at": closed.isoformat() if merged else None,
                               "outcome_3class": outcome, "label_merged": merged}))
    for i, (outcome, merged) in enumerate([("lands_clean", True), ("goes_nowhere", False)]):
        opened = now - timedelta(days=90 - i)
        closed = opened + timedelta(days=1)
        rows.append((None, {**base, "repo": CORPUS_REPO, "pr_number": 100 + i, "head_sha": f"{0xb000 + i:040x}",
                            "created_at": opened.isoformat(), "closed_at": closed.isoformat(),
                            "merged_at": closed.isoformat() if merged else None,
                            "outcome_3class": outcome, "label_merged": merged}))
    return rows


def score_rows(now: datetime) -> list[dict]:
    """Rows as the scorer writes them (services/scorer/scorer/store.py COLUMNS): ranked or unranked, never half."""
    rows = []
    for i, (clean, rework, band) in enumerate([(0.62, 0.21, "senior_recommended"), (0.41, 0.30, "review_first"),
                                                (0.18, 0.22, "standard")]):
        rank = round(clean + 0.6 * rework, 4)
        rows.append({"delivery_id": f"seed-{50 + i}", "pr_number": 50 + i, "head_sha": f"{0xc000 + i:040x}",
                     "trigger": "opened", "p_lands_clean": clean, "p_lands_after_rework": rework,
                     "p_goes_nowhere": round(1 - clean - rework, 4), "rank_score": rank, "rank_band": band,
                     "rank_mode": "merge_first", "model_version": MODEL_VERSION, "miner_version": "7.2.2",
                     "layer_weight": 0.0, "unranked_reason": None, "scored_at": now - timedelta(hours=3 * (i + 1))})
    rows.append({"delivery_id": "seed-53", "pr_number": 53, "head_sha": f"{0xc003:040x}", "trigger": "opened",
                 "p_lands_clean": None, "p_lands_after_rework": None, "p_goes_nowhere": None, "rank_score": None,
                 "rank_band": None, "rank_mode": None, "model_version": None, "miner_version": "7.2.2",
                 "layer_weight": None, "unranked_reason": "model_unavailable", "scored_at": now - timedelta(hours=1)})
    return rows


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--env-file", default=str(ROOT / ".env"))
    args = p.parse_args()
    env = read_env(Path(args.env_file))
    url = env.get("SEED_DATABASE_URL") or (
        f"postgresql://postgres:{env.get('POSTGRES_PASSWORD', 'riffle-local-admin')}"
        f"@localhost:{env.get('POSTGRES_PORT', '5432')}/riffle")

    install = json.loads((FIXTURES / "webhooks" / "installation.created.json").read_text(encoding="utf-8"))
    tenant = str(install["installation"]["id"])
    account = install["installation"]["account"]
    now = datetime.now(timezone.utc).replace(microsecond=0)
    config = settings_document()

    with psycopg.connect(url, autocommit=False) as c:
        c.execute("DELETE FROM tenants WHERE tenant_id = %s", (tenant,))        # cascades to every tenant table
        c.execute('DELETE FROM mined_prs WHERE "tenant_id" IS NULL AND "repo" = %s', (CORPUS_REPO,))
        c.execute("INSERT INTO tenants (tenant_id, account_login, account_type, plan) VALUES (%s, %s, %s, 'free')",
                  (tenant, account["login"], account["type"]))
        for r in install["repositories"]:
            c.execute("INSERT INTO repos (tenant_id, repo_id, full_name, default_branch) VALUES (%s, %s, %s, 'main')",
                      (tenant, r["id"], r["full_name"]))
        c.execute("INSERT INTO tenant_settings (tenant_id, config, updated_by) VALUES (%s, %s, %s)",
                  (tenant, Jsonb(config), "acme-admin"))
        mined = mined_rows(now)
        for owner, row in mined:
            # Every name quoted: 14 columns are mixed case (LA, Entropy, ...), see the mined_prs migration.
            cols = ", ".join('"' + k + '"' for k in ["tenant_id", *row])
            marks = ", ".join(["%s"] * (len(row) + 1))
            c.execute(f"INSERT INTO mined_prs ({cols}) VALUES ({marks})", [owner, *row.values()])
        scores = score_rows(now)
        for s in scores:
            s = {**s, "tenant_id": tenant, "repo": "acme-corp/payments"}
            c.execute(f"INSERT INTO score_results ({', '.join(s)}) VALUES ({', '.join(['%s'] * len(s))})",
                      list(s.values()))
    print(f"seeded tenant {tenant} ({account['login']}): {len(install['repositories'])} repos, settings, "
          f"{sum(1 for o, _ in mined if o)} tenant and {sum(1 for o, _ in mined if not o)} corpus mined_prs rows, "
          f"{len(scores)} score_results")


if __name__ == "__main__":
    main()
