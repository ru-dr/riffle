"""
promote.py - which registered version serves (@champion), and which old versions are removed (ADR 0030).

    python promote.py --tracking-uri http://mlflow:5000            # show what it would do
    python promote.py --tracking-uri http://mlflow:5000 --apply    # do it (the daily CronJob)
    python promote.py --rollback riffle-outcome-acme-payments --apply

The trainer (services/trainer) registers each version without an alias: "the registry decides". This is that
decision, for every registered model named riffle-outcome-*: the global riffle-outcome-setup-g and each repo's own.

1. Promote. The newest version with no alias and no `promotion` tag is the candidate. It becomes @champion only if
   its validation skill is not worse than the version it replaces by more than model_gates.MAX_SKILL_DROP; the
   replaced version becomes @previous. Otherwise the candidate is tagged promotion=rejected with the reason and
   @champion stays where it was, so a weaker model never replaces a better one.
     - A repo model is compared on its seen_repos_val_skill with the better of: the repo's current champion, and the
       global champion scored by the trainer on the same held-out rows (champion_on_the_same_rows_val_skill). A
       repo model that cannot beat the global model is never served.
     - A global model is compared on new_repos_val_skill (trainer) or by_repo_skill (register_model.py). It is held,
       not decided, until its version carries gates=passed: the bias gates of model_gates.py run on the notebook's
       eval reports, which a trainer run does not write.
     - A version with no validation skill is rejected.
2. Prune. Keeps @champion, @previous and the newest KEEP versions of each model; deletes the other versions older
   than MAX_AGE_DAYS, and marks their runs deleted (`mlflow gc` on the server frees their files).
3. Rollback. @champion back to @previous, and @previous to the version that one replaced, when it is still there.
   By hand (--rollback), or automatically (ADR 0037) when the champion's live numbers, written on the version by
   the daily health job (health.py: live_skill, live_outcomes, live_checked_at), meet the model's auto_rollback
   rule: live skill below its validation skill by more than max_skill_drop, on at least min_outcomes outcomes,
   measured in the last LIVE_MAX_AGE_HOURS. A repo model follows its tenant's rule (org_rules model.lifecycle,
   the registered-model tag riffle_lifecycle that health.py keeps current); the global model follows the
   platform's (RIFFLE_GLOBAL_AUTO_ROLLBACK, off unless set), never one tenant's. Too few outcomes, or no live
   numbers, is not enough data: nothing happens. A run that rolls a model back decides its candidate next time.
   The tenant's promotion rule also applies to its repo models: max_skill_drop in place of MAX_SKILL_DROP, and a
   candidate whose validation calibration error is above calibration_limit is rejected.

Every decision is written on the version as tags (promotion, promoted_at, replaces, compared_with, reason), so the
registry records why each version serves or does not. Needs mlflow (mlflow-skinny is enough).
"""
from __future__ import annotations

import argparse
import calendar
import json
import os
import sys
import time
from dataclasses import dataclass, field

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.dirname(HERE)]
from model_gates import MAX_SKILL_DROP  # noqa: E402
import lifecycle as L  # noqa: E402

PREFIX = "riffle-outcome"
GLOBAL_MODEL = os.environ.get("RIFFLE_GLOBAL_MODEL", "riffle-outcome-setup-g")
GLOBAL_MODELS = (GLOBAL_MODEL, GLOBAL_MODEL + "-gitonly")     # the git-only global model is promoted the same way
CHAMPION, PREVIOUS = "champion", "previous"
KEEP = int(os.environ.get("RIFFLE_KEEP_VERSIONS", "5"))
MAX_AGE_DAYS = float(os.environ.get("RIFFLE_MAX_VERSION_AGE_DAYS", "90"))
DAY_MS = 86400 * 1000
POLICY_TAG = "riffle_lifecycle"            # set on each repo model by health.py: its tenant's rules
LIVE_TAGS = ("live_skill", "live_calibration_error", "live_outcomes", "live_window_days", "live_checked_at")
LIVE_MAX_AGE_HOURS = float(os.environ.get("RIFFLE_LIVE_MAX_AGE_HOURS", "48"))


def global_policy() -> dict:
    """The global model's rules: the contract defaults, automatic rollback only when the platform switches it on."""
    rules = L.settings()[0]
    rules["auto_rollback"]["enabled"] = os.environ.get("RIFFLE_GLOBAL_AUTO_ROLLBACK", "") in ("1", "true", "yes")
    rules["promotion"]["max_skill_drop"] = MAX_SKILL_DROP
    return rules


def policy_of(client, name) -> dict:
    """promotion and auto_rollback for one model: its tenant's (the riffle_lifecycle tag) for a repo model, the
    platform's for the global one. A repo model without the tag gets the contract defaults."""
    if name in GLOBAL_MODELS:
        return global_policy()
    try:
        raw = (client.get_registered_model(name).tags or {}).get(POLICY_TAG)
        given = json.loads(raw) if raw else {}
    except Exception:  # noqa: BLE001  no tag, unreadable tag or a client without it: the defaults
        given = {}
    return L.settings({"model": {"lifecycle": given}})[0]


def live_rollback(tags: dict, global_model: bool, policy: dict, now_ms: float) -> str | None:
    """Why the champion should go back, from the live numbers health.py wrote on it; None also when they are
    missing, stale or too few."""
    try:
        checked = calendar.timegm(time.strptime(tags["live_checked_at"], "%Y-%m-%dT%H:%M:%SZ"))
        live, n = float(tags["live_skill"]), int(tags["live_outcomes"])
    except (KeyError, TypeError, ValueError):
        return None
    if now_ms / 1000 - checked > LIVE_MAX_AGE_HOURS * 3600:
        return None
    return L.rollback_reason(live, skill_of(tags, global_model), n, policy["auto_rollback"])


def calibration_of(tags: dict, global_model: bool) -> float | None:
    for key in (("new_repos_val_calibration_error",) if global_model else ("seen_repos_val_calibration_error",)):
        try:
            return float(tags[key])
        except (KeyError, TypeError, ValueError):
            continue
    return None


def skill_of(tags: dict, global_model: bool) -> float | None:
    for key in (("new_repos_val_skill", "by_repo_skill") if global_model else ("seen_repos_val_skill",)):
        try:
            return float(tags[key])
        except (KeyError, TypeError, ValueError):
            continue
    return None


@dataclass
class Plan:
    model: str
    actions: list = field(default_factory=list)       # (kind, version, detail)

    def add(self, kind, version, detail=""):
        self.actions.append((kind, str(version), detail))


def versions_of(client, name):
    out, token = [], None
    while True:
        page = client.search_model_versions(f"name='{name}'", max_results=200, page_token=token)
        out += list(page)
        token = getattr(page, "token", None)
        if not token:
            return out


def model_names(client):
    out, token = [], None
    while True:
        page = client.search_registered_models(filter_string=f"name LIKE '{PREFIX}%'", max_results=200,
                                               page_token=token)
        out += [m.name for m in page]
        token = getattr(page, "token", None)
        if not token:
            return out


def alias_version(client, name, alias):
    try:
        return client.get_model_version_by_alias(name, alias)
    except Exception:  # noqa: BLE001  no such alias yet
        return None


def decide(client, name, versions) -> Plan:
    """What should happen to one model's versions: promotion of the candidate, then pruning."""
    plan = Plan(name)
    is_global = name in GLOBAL_MODELS
    champ, prev = alias_version(client, name, CHAMPION), alias_version(client, name, PREVIOUS)
    # Asked by alias: a version search does not say which aliases a version has.
    aliased = {str(x.version) for x in (champ, prev) if x is not None} | \
              {str(v.version) for v in versions if getattr(v, "aliases", None)}
    candidates = sorted((v for v in versions if str(v.version) not in aliased and "promotion" not in (v.tags or {})),
                        key=lambda v: int(v.version), reverse=True)
    policy = policy_of(client, name)
    max_drop = float(policy["promotion"]["max_skill_drop"])
    limit = policy["promotion"]["calibration_limit"]
    why = live_rollback(champ.tags or {}, is_global, policy, time.time() * 1000) if champ is not None else None
    if why and prev is not None:
        # The champion does worse live than in validation: back to @previous; the candidate waits for the next run.
        plan.add("rollback", champ.version, why)
        candidates = []
    elif why:
        plan.add("hold", champ.version, f"would roll back ({why}), but there is no @previous")
    for older in candidates[1:]:                       # only the newest is a candidate; older ones were skipped
        plan.add("tag", older.version, "superseded: a newer version was registered before this one was decided")
    if candidates:
        cand = candidates[0]
        tags = cand.tags or {}
        new = skill_of(tags, is_global)
        if is_global and tags.get("gates") != "passed":
            plan.add("hold", cand.version, "global model: waiting for gates=passed (model_gates.py)")
        elif new is None:
            plan.add("reject", cand.version, "no validation skill on the version")
        elif limit is not None and (cal := calibration_of(tags, is_global)) is not None and cal > float(limit):
            plan.add("reject", cand.version, f"validation calibration error {cal:.4f} is above the limit {limit}")
        else:
            bases = []
            if champ is not None and skill_of(champ.tags or {}, is_global) is not None:
                bases.append((skill_of(champ.tags, is_global), f"{name} v{champ.version} (champion)"))
            if not is_global and tags.get("champion_on_the_same_rows_val_skill") not in (None, ""):
                bases.append((float(tags["champion_on_the_same_rows_val_skill"]),
                              "the global champion on the same held-out rows"))
            base, against = max(bases) if bases else (None, "nothing (first version)")
            if base is None or new >= base - max_drop:
                plan.add("promote", cand.version, f"skill {new:.4f} vs {against} "
                                                  f"{'' if base is None else f'{base:.4f}'}".rstrip())
            else:
                plan.add("reject", cand.version, f"skill {new:.4f} is below {against} {base:.4f} "
                                                 f"by more than {max_drop:g}")
    # prune: never a version with an alias, never one of the newest KEEP, only those older than MAX_AGE_DAYS
    promoted = {a[1] for a in plan.actions if a[0] == "promote"}
    keep = {str(v.version) for v in sorted(versions, key=lambda v: int(v.version), reverse=True)[:KEEP]}
    now = time.time() * 1000
    for v in versions:
        if str(v.version) in aliased or str(v.version) in keep or str(v.version) in promoted:
            continue
        if now - int(v.creation_timestamp) > MAX_AGE_DAYS * DAY_MS:
            plan.add("delete", v.version, f"older than {MAX_AGE_DAYS:g} days and not among the newest {KEEP}")
    return plan


def apply(client, plan: Plan, versions) -> None:
    by_version = {str(v.version): v for v in versions}
    stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    for kind, version, detail in plan.actions:
        name = plan.model
        if kind == "promote":
            champ = alias_version(client, name, CHAMPION)
            if champ is not None:
                client.set_registered_model_alias(name, PREVIOUS, champ.version)
                client.set_model_version_tag(name, version, "replaces", str(champ.version))
            client.set_registered_model_alias(name, CHAMPION, version)
            for k, v in (("promotion", "promoted"), ("promoted_at", stamp), ("compared_with", detail)):
                client.set_model_version_tag(name, version, k, v)
        elif kind == "rollback":
            rollback(client, name, reason=detail)
        elif kind in ("reject", "tag"):
            client.set_model_version_tag(name, version, "promotion", "rejected" if kind == "reject" else "superseded")
            client.set_model_version_tag(name, version, "reason", detail[:500])
        elif kind == "delete":
            run_id = getattr(by_version.get(version), "run_id", None)
            client.delete_model_version(name, version)
            if run_id:
                try:
                    client.delete_run(run_id)
                except Exception:  # noqa: BLE001  the run is shared or already gone
                    pass
        # hold: nothing to write; it is decided again next time


def rollback(client, name, reason: str = "by hand") -> str:
    champ, prev = alias_version(client, name, CHAMPION), alias_version(client, name, PREVIOUS)
    if prev is None:
        raise SystemExit(f"{name}: nothing to roll back to (no @previous)")
    client.set_registered_model_alias(name, CHAMPION, prev.version)
    before = (prev.tags or {}).get("replaces")
    if before and any(str(v.version) == before for v in versions_of(client, name)):
        client.set_registered_model_alias(name, PREVIOUS, before)
    else:
        client.delete_registered_model_alias(name, PREVIOUS)
    if champ is not None:
        client.set_model_version_tag(name, champ.version, "promotion", "rolled back")
        client.set_model_version_tag(name, champ.version, "rollback_reason", reason[:500])
        client.set_model_version_tag(name, champ.version, "rolled_back_at",
                                     time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
    # The restored version's live numbers are from its earlier time as champion: health.py measures it afresh.
    for key in LIVE_TAGS:
        if key in (prev.tags or {}):
            try:
                client.delete_model_version_tag(name, prev.version, key)
            except Exception:  # noqa: BLE001  already gone
                pass
    return f"{name}: @champion v{champ.version if champ else '-'} -> v{prev.version} ({reason})"


def run(client, do_apply: bool) -> list[Plan]:
    plans = []
    for name in model_names(client):
        versions = versions_of(client, name)
        plan = decide(client, name, versions)
        if do_apply:
            apply(client, plan, versions)
        plans.append(plan)
    return plans


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--tracking-uri", default=os.environ.get("MLFLOW_TRACKING_URI"))
    ap.add_argument("--apply", action="store_true", help="promote, tag and delete; without it, only show the plan")
    ap.add_argument("--rollback", metavar="MODEL", help="move @champion of MODEL back to @previous")
    args = ap.parse_args(argv)
    if not args.tracking_uri:
        raise SystemExit("--tracking-uri or MLFLOW_TRACKING_URI is required")
    from mlflow.tracking import MlflowClient
    client = MlflowClient(tracking_uri=args.tracking_uri)
    if args.rollback:
        print(rollback(client, args.rollback) if args.apply else f"would roll back {args.rollback} (add --apply)")
        return
    plans = run(client, args.apply)
    for p in plans:
        for kind, version, detail in p.actions:
            print(f"{'' if args.apply else 'would '}{kind} {p.model} v{version}: {detail}")
    print(json.dumps({"applied": args.apply, "models": len(plans),
                      "actions": sum(len(p.actions) for p in plans)}))


if __name__ == "__main__":
    main()
