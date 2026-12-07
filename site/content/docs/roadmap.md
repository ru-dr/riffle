This page lists only work that is written down somewhere in the repository:
open pull requests, keys a contract marks as not built, and the `## Open`
sections of the decision records. It gives no dates. Each item names its
source, so you can check whether it has moved on.

Decision records (ADRs) live in `docs/adr/` on the
[`dev` branch](https://github.com/ru-dr/riffle/tree/dev/docs/adr); `main`
carries only what ships.

## Current milestone: a working MVP

The core loop is on `main`: intake, the pr-miner, the scorer, the
scorelog-writer, the outcome labeller, the dashboard and the GitHub check
run, with the model lifecycle jobs and the guided install
(see the [changelog](/docs/reference/changelog)). What is still under way
for it is in open pull requests:

| Item | State | Source |
| --- | --- | --- |
| The setup runs unattended on a fresh fork, global training survives Kueue's readiness timeout, and an optional first model is trained during setup | Open pull request | [#256](https://github.com/ru-dr/riffle/pull/256) |
| The dashboard with one place per thing: repositories, settings, queue and PR page, one set of terms | Draft | [#257](https://github.com/ru-dr/riffle/pull/257) |
| An optional comment on the pull request with the band only, off by default (ADR 0020, `org_config` 5.3). Existing installations must accept "Pull requests: write" | Draft | [#258](https://github.com/ru-dr/riffle/pull/258) |
| `.github/riffle.yml` read into per-repository settings. Today the schema describes the file, but nothing reads it | Draft | [#259](https://github.com/ru-dr/riffle/pull/259) |
| A live queue over server-sent events, keyboard shortcuts, inline reasons, first-run steps and a stale-score tag (ADR 0046) | Draft | [#261](https://github.com/ru-dr/riffle/pull/261) |
| The four dashboard changes above, brought to `dev` together | Open pull request | [#262](https://github.com/ru-dr/riffle/pull/262) |

### The first model

Until a model is registered as `riffle-outcome-setup-g@champion`, every pull
request is shown unranked. The weekly `global-training` job is suspended in
`infra/k8s/platform/training/global-training.yaml` until a data release is
uploaded to the snapshots bucket. Pull request
[#256](https://github.com/ru-dr/riffle/pull/256) adds a setup question that
uploads the dataset and runs the first training and promotion.

## Next

| Item | State | Source |
| --- | --- | --- |
| Drift for the global model, pooled over tenants, with a retrain when it drifts (ADR 0047). Global automatic rollback stays off | Draft | [#263](https://github.com/ru-dr/riffle/pull/263) |
| The live pr-miner producing the batch miner's rows, with LLM and vulnerability lookups opt-in per account and off by default; a git-only model for rows that are not enriched (`org_rules` 5.6, `pr_features` 1.1) | Draft, not to be merged as is | [#260](https://github.com/ru-dr/riffle/pull/260) |
| A CronJob to train the git-only model | Planned; waits for #256 | [#260](https://github.com/ru-dr/riffle/pull/260) |
| Notifications | Specified, not built (`x-riffle-phase: later`) | `contracts/org_config.schema.json`, `notifications` |
| Test reports as a rule source, and test classes | Specified, not built (`x-riffle-phase: later`) | `contracts/org_rules.schema.json` |
| A custom ranking formula beside `merge_first` and `risk_first` | Not built | `org_config` `ranking.mode` description; ADR 0019 |
| Staging deploys each new image automatically (ADR 0042) | On `dev` only | `git log origin/main..origin/dev` |

## Open design decisions

Questions the decision records leave open. Each is undecided until a new ADR
or a change to the record settles it.

**Model and ranking**

- How the weight of a repository's own model grows against the global one:
  a fixed ramp, learned from holdout, or both (ADR 0001).
- Whether `risk_first` should offer an interim score before a breakage model
  exists; the formula grammar; what band names mean under each mode
  (ADR 0019).
- Band floors: the default is marked not final
  (`x-riffle-decision-pending` on `org_config` `floors`).
- How often required CI really fails, and whether older CI results can be
  recovered, before CI is used as a label again (ADR 0021).
- Why setup G's reason quality is low, and the calibration of
  `p_label_ci_technical` (ADR 0023).
- Whether global automatic rollback should be on in staging; how far
  validation skill and live skill differ on real tenants (ADR 0037).

**On GitHub**

- Whether the comment shows the queue position or the band, and to whom
  (ADR 0020). The draft in [#258](https://github.com/ru-dr/riffle/pull/258)
  shows the band only.

**Data and tenants**

- How long score log rows are kept while a tenant stays installed (ADR 0024).
- The grace period before a tenant's data is deleted, and how long a
  decrypted data key may be cached (ADRs 0025 and 0028).
- Re-wrapping data keys when the key-encryption key rotates: not built
  (ADR 0028).
- Refreshing the pr-miner's history after the backfill, encrypting it with
  the tenant's key, and deleting it on uninstall (ADR 0044).
- Whether the installation worker submits the tenant workflows, and which
  steps beyond the backfill get templates (ADR 0041).

**Dashboard and AI summary**

- An audit log of settings changes; only the last save is kept today
  (ADR 0036).
- A response cache and a per-installation limit shared across pods for the
  AI summary; today the limit is per pod (ADR 0034).
- Who may regenerate a summary (ADR 0038).

**Operations**

- Whether staging runs a smoke test after each automatic rollout (ADR 0042).
- Who checks the repository's Security tab now that Dependabot is off
  (ADR 0031).
