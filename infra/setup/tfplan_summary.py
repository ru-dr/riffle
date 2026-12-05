#!/usr/bin/env python3
"""Summarise `terraform show -json <plan>` (read on stdin) without printing any value.

Prints the counts per action and every resource that would be destroyed or replaced.
Exit code: 0 when the plan changes something, 3 when it changes nothing.
"""
import json
import sys


def summarise(plan):
    counts = {"create": 0, "update": 0, "replace": 0, "delete": 0}
    risky = []
    for rc in plan.get("resource_changes", []):
        actions = rc.get("change", {}).get("actions", [])
        if actions in (["no-op"], ["read"]):
            continue
        if "delete" in actions and "create" in actions:
            kind = "replace"
        elif actions:
            kind = actions[0]
        else:
            continue
        counts[kind] = counts.get(kind, 0) + 1
        if kind in ("replace", "delete"):
            risky.append("%s %s" % (kind, rc.get("address", "?")))
    return counts, risky


def main():
    counts, risky = summarise(json.load(sys.stdin))
    print("%(create)d to create, %(update)d to update, %(replace)d to replace, %(delete)d to destroy" % counts)
    for line in risky:
        print("  " + line)
    return 0 if sum(counts.values()) else 3


if __name__ == "__main__":
    sys.exit(main())
