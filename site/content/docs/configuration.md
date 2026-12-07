Riffle is configured on the dashboard's Settings page and with versioned
YAML files: organisation-wide defaults, and per-repository overrides that merge
on top. Settings never change what the model sees or learns. Anything that does
belongs in rules, which are to be hashed into `model_version` (not built
yet).

## What takes effect today

The schema describes every key Riffle will support. Today the scorer uses
these, from the dashboard or a file:

| Key | Does |
| --- | --- |
| `mode` | `active`, `shadow` or `off`; see [Shadow mode](/docs/concepts/shadow-mode) |
| `ranking.mode` | Orders the queue: `merge_first` or `risk_first` |
| `rank_bands.percentile.senior_recommended_top_fraction` | Share of a repository's recent ranks in Senior review |
| `rank_bands.percentile.review_first_top_fraction` | Share in Review first or above |
| `rank_bands.min_scored_prs` | Scored PRs a repository needs before bands start |

`app-github` also uses `pr_output.post_comment` and
`pr_output.bands_with_comment` for the optional comment, but only as saved on
the dashboard: it does not read the files. Every other key is checked
against the schema and stored, but not used yet.

## On the dashboard

Some settings are edited on the dashboard's Settings page instead of a file
(ADR 0036). Only the account's owner, or an owner of the organisation on
GitHub, can save them; everyone else sees them read-only.

| Setting | Key | Default |
| --- | --- | --- |
| Mode | `mode`: `active`, `shadow` or `off` | `active` |
| Ranking | `ranking.mode`: `merge_first` (likely to land first) or `risk_first` (likely to merge and then break first) | `merge_first` |
| Senior review share | `rank_bands.percentile.senior_recommended_top_fraction` | 5% |
| Review first share | `rank_bands.percentile.review_first_top_fraction` | 20% |
| Scored PRs before bands start | `rank_bands.min_scored_prs` | 20 |
| Repository on or off | per repository | on |
| AI summary | opt-in per installation | off |
| Comment on pull requests | `pr_output.post_comment`, and the bands in `pr_output.bands_with_comment` | off; Review first and Senior review |

A `riffle.yml` file overrides the dashboard for the keys it sets; the
Settings page lists the files in force and any that are invalid.

A repository turned off is not scored, but its pull requests are still stored
and listed, unranked with `repo_disabled`, so nothing is hidden. The AI summary is on demand: when
it is on, the pull request page shows an "Ask AI" button, and only a click
sends that pull request's title and diff
(capped, with secrets redacted) to the configured LLM provider; nothing is sent
while it is off. None of these change what the model sees.

## Where the files live

| File | Location | Scope |
| --- | --- | --- |
| Organisation settings | `.github/riffle.yml` in the org's `.github` repository | Every repository |
| Repository settings | `.github/riffle.yml` in the repository | That repository; merges over the org file |
| Organisation rules | `riffle/rules.yml` in the org's `.github` repository | Every repository (planned) |
| Repository rules | `.github/riffle/rules.yml` | Appended after org rules, limited to that repository (planned) |

Settings files are read from the default branch only, so a pull request cannot
change the settings it is judged by. Riffle reads them when the App is
installed or given new repositories, and again on every push to the default
branch. The App needs the repository permission **Contents: read**, and the org
file is read only if the installation covers the `.github` repository. Rules
files are not read yet.

The dashboard's installation worker reads each file into Postgres
(`repo_settings`), and the scorer merges them at read time, caching a
tenant's settings for a minute. No service compiles the rules files yet (see
[Rules](/docs/configuration/rules)).

## An organisation file

```yaml
# your-org/.github  →  .github/riffle.yml
schema_version: "5.0"
organization:
  outcome_sharing: { enabled: false }
  data_retention: { store_diffs: false, retention_days: 180 }
  locked_keys: ["/organization", "/llm/provider", "/llm/send"]
scope:
  quiet_authors: ["dependabot[bot]", "renovate[bot]"]
llm:
  provider: none
  send: features_only
reviewer_routing: { mode: suggest, use_codeowners: true }
review_targets: { standard_hours: 8 }
```

## A repository file

```yaml
# your-org/your-repo  →  .github/riffle.yml
schema_version: "5.0"
mode: active
scope:
  base_branches: ["develop", "release/.*"]
rank_bands:
  percentile: { senior_recommended_top_fraction: 0.05, review_first_top_fraction: 0.25 }
floors:
  paths:
    - { pattern: "src/auth/**", min_band: senior_recommended }
reviewer_routing:
  senior_reviewers: ["@your-org/backend-leads"]
  groups:
    - { name: frontend, paths: ["web/**"], reviewers: ["@your-org/frontend"] }
  max_open_reviews_per_reviewer: 5
```

## Modes

| `mode` | Scores and ranks | Posts to GitHub (check run, comment) | Dashboard |
| --- | --- | --- | --- |
| `active` | yes | yes | ranks |
| `shadow` | yes, and logs and learns as `active` | no | ranks, with a "Shadow mode" notice |
| `off` | no: listed unranked, `mode_off` | no | lists PRs unranked, with a "Riffle is off" notice |

`shadow` is the safe way to evaluate Riffle before it touches anyone's queue.
The mode is set for the whole account on the Settings page (General), and like
any other key it can be set in the org's or a repository's `.github/riffle.yml`
(a repository file can put one repository in `shadow`). The scorer reads the
merged value for each repository. Settings Riffle cannot read count as `active`.

## How files merge

For each repository, in order, later wins:

1. Built-in defaults
2. The dashboard's settings
3. The organisation file
4. The repository file

Nested keys merge one by one. Arrays replace, unless the schema marks them
`x-riffle-merge: union` (for example `scope.quiet_authors`), when the
repository's entries are added. Keys marked `x-riffle-org-only` (such as
`organization`, `dashboard` and `monitoring`) are ignored in a repository file,
and the JSON pointers in `organization.locked_keys` (by default
`/organization`, `/llm/provider` and `/llm/send`) are put back as they were
before the repository file.

## Versions

Config files declare `schema_version: "major.minor"`. A minor bump adds
optional keys; a major bump renames or removes keys, and old keys stay
accepted for one minor version.

| File vs schema | Result |
| --- | --- |
| Same major, minor at or below the schema's | Accepted |
| Different major | Rejected; the error is shown on the Settings page |

**An invalid file never stops scoring.** Riffle keeps the last valid version
of that file in force and shows the error on the Settings page. A file that is
valid alone but makes the merged settings invalid (for example a Senior review
share above the Review first share) is left out for that repository: first the
repository file, then the organisation file.

Every key, allowed value and default is in the
[configuration reference](/docs/configuration/reference).
