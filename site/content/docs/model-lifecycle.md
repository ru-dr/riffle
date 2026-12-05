A model is registered, promoted, watched and replaced by scheduled jobs.
No person has to move a model into service, and no job other than the
promoter ever does (ADRs 0030 and 0037).

```mermaid
%% caption: The daily cycle, in UTC
graph LR
  health["05:00 model-health<br/>drift, live skill"] --> promote["06:00 promote-models<br/>@champion, rollback"]
  promote --> retrain["07:00 retrain-models<br/>due repo models"]
  retrain -.->|new version, no alias| promote
  global["Sun 02:00 global-training<br/>(suspended)"] -.->|new version, no alias| promote
```

## Which model serves

| Model | Name in the registry | Serves |
| --- | --- | --- |
| Global | `riffle-outcome-setup-g@champion` | Every repository without its own model, and every repository on the free plan |
| A repository's own | `riffle-outcome-<owner>-<repo>@champion` | That repository, on the pro plan |

A repository's own model is not fitted from nothing: most repositories have
too few pull requests for that. The trainer takes the global champion and
continues it on that repository's pull requests, refits its calibration on
the repository's held-out rows, and keeps whatever the repository is too small
to improve. The scorer checks the registry every minute and swaps a new
champion in whole, so a request never mixes two versions.

## The jobs

| When (UTC) | Job | What it does |
| --- | --- | --- |
| Daily 05:00 | `model-health` | For each tenant and repository: drift (PSI of the predicted outcomes and the top inputs, against the repository's own recent past), live skill and calibration on outcomes already known, a status (`ok`, `warn`, `drift`, `insufficient_data`), and whether a retrain is due |
| Daily 06:00 | `promote-models` | A new version becomes `@champion` only if it is not worse than the one it replaces; the old one becomes `@previous`. Rolls a champion back when its live skill falls too far below its validation skill. Deletes old versions |
| Daily 07:00 | `retrain-models` | Retrains the repository models marked due, one at a time, through the bounded training queue |
| Sundays 02:00 | `global-training` | Trains the global model from the data release and runs the bias gates. Suspended until a data release is published |

Every training run registers its version without an alias; the next
morning's promotion decides. A repository's model must also beat the global
model on the same rows before it serves.

## Settings per tenant

Stored per installation and laid over the contract defaults:

| Setting | Default | Contract |
| --- | --- | --- |
| Retrain schedule, and minimum new outcomes | weekly, 200 | `org_rules` `model.lifecycle.retrain` |
| Retrain when drifted | on | `org_rules` `model.lifecycle.retrain.on_drift` |
| Promotion tolerance | skill drop 0.005; calibration limit 0.03 | `org_rules` `model.lifecycle.promotion` |
| Automatic rollback | on: 14 days, 200 outcomes, skill drop 0.05 | `org_rules` `model.lifecycle.auto_rollback` |
| Extra calibration | none | `org_rules` `model.lifecycle.calibration` |
| Drift watch | PSI, threshold 0.2, 7-day window | `org_config` `monitoring.drift` |

The lifecycle settings are in `org_rules` because they decide which model
serves. Repository models, and so these settings, apply on the pro plan. The
global model is rolled back only on the platform's own rule, never on one
tenant's.

## Backpressure

Every training Job goes through the Kueue queue `training` (16 CPU, 64 GiB
memory), on Spot capacity. Work beyond that waits; it never runs alongside.
The bound is a product invariant, not a cost setting.

The operational detail (manual promotion and rollback, starting a job now)
is in the [handbook](https://github.com/ru-dr/riffle/blob/main/docs/handbook.md),
`services/trainer/README.md` and `infra/k8s/README.md`.
