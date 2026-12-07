Shadow mode is meant to let Riffle score a repository and learn from it
without posting anything on its pull requests.

**It is not on `main` yet.** The settings contract declares it, but no
service on `main` reads the `mode` setting. It is built in draft pull request
[#265](https://github.com/ru-dr/riffle/pull/265), not merged yet: there,
`shadow` scores and stores as usual but posts nothing to GitHub, and `off`
stores each pull request unranked with `mode_off`. This page will describe it
in full once that lands.

## What the schema declares

`mode` is a key of `.github/riffle.yml`
(`contracts/org_config.schema.json`):

| `mode` | What the schema says |
| --- | --- |
| `active` (default) | Normal operation |
| `shadow` | "scores, learns and logs but posts nothing" |
| `off` | Off |

Like every setting, it never changes what the model sees. No other detail of
shadow mode (what is logged, what the dashboard shows, how a repository moves
from shadow to active) is specified yet.

## What exists today

| Option | What happens |
| --- | --- |
| Turn a repository off on the Settings page | Its pull requests are stored, published and listed on the dashboard, unranked with `repo_disabled`, and not run through the model. The Riffle check run is still posted, saying ranking is turned off. A repository that is off does not count toward the free plan's five ranked repositories |
| Leave the App off a repository | GitHub lets an installation cover selected repositories only. Riffle receives no events for the others, so it neither scores nor posts there |

Neither is shadow mode: the first still posts a check run and computes no
probabilities, and the second sees nothing.

## Evaluating Riffle before it touches the queue

Two things help today without shadow mode:

- **The history backfill.** A newly enabled repository's recent history is
  mined (see [History backfill](/docs/architecture/backfill)), so its pull
  requests have history to be scored against from the start.
- **The model status.** Once outcomes arrive, the Model section of the
  Settings page shows each repository's live skill and calibration (see
  [Holdout and lift](/docs/concepts/holdout-and-lift)).

The check run Riffle posts is always neutral, so it never blocks a merge,
whatever the mode.
