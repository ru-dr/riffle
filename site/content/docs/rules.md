Rules declare how an organisation manages its code: which paths are critical,
who owns what, which CI checks matter, what counts as a fix. They are the only
configuration meant to change what the model sees, which is why they are kept
apart from settings.

**The rules compiler is not built.** The format is fully specified in
`contracts/org_rules.schema.json`, but nothing reads `riffle/rules.yml` or
`.github/riffle/rules.yml` today, and the model reads none of the declared
columns below. The one part of the rules contract in use is
`model.lifecycle`, which is edited on the dashboard, not in a file (see
[What is read today](#what-is-read-today)).

## Where rules would live

| File | Location | `level` |
| --- | --- | --- |
| Organisation rules | `riffle/rules.yml` in the org's `.github` repository | `org` |
| Repository rules | `.github/riffle/rules.yml` | `repo`; appended after the org rules and limited to that repository |

A file needs `schema_version`, `level` and `rules`. `includes` can pull in
other rule files from the same repository (up to 50, resolved depth-first, at
most two deep), so a large organisation can split rules by team. Rules are to
be read from the default branch only, point-in-time from the git history of
the file. An invalid file keeps the last valid compiled rules and posts a
notice.

## Rule shape: kind, match, value

Every rule is one flat object. `kind` decides which other fields it accepts.

```yaml
schema_version: "5.5"
level: org
rules:
  - { id: auth-critical, kind: path_tier, match: "src/auth/**", value: critical }
  - { id: auth-tag, kind: sensitivity, match: "src/auth/**", value: authn }
  - { id: owners, kind: owner, match: ".github/CODEOWNERS", value: "@your-org/backend", import_codeowners: true }
  - id: release-branches
    kind: branch_class
    match: "release/*"
    value: release
    applies_to: { repos: ["your-org/api"] }
```

| Field | Meaning |
| --- | --- |
| `id` | Rule identifier: lower case letters, digits and hyphens |
| `kind` | Rule kind |
| `match` | A path glob, branch glob, regex, label or name, depending on the kind |
| `value` | What a match means, from the kind's fixed list |
| `applies_to` | Optional: `repos` (default every repository; ignored in a repository file), `paths`, `branches` |
| `priority` | `0`–`100`, default `50` |
| `enabled` | `false` turns the rule off without removing it |
| `note` | Free text, up to 300 characters |

A file may hold up to 2,000 rules.

## Rule kinds

| Kind | `match` | `value` |
| --- | --- | --- |
| `path_tier` | Path glob | `low`, `normal`, `elevated`, `critical` |
| `path_class` | Path glob | `excluded`, `vendored`, `generated`, `lockfile`, `test`, `test_fixture`, `docs`, `config`, `build_config`, `dependency_manifest`, `i18n` |
| `sensitivity` | Path glob | `authn`, `authz`, `payments`, `pii`, `secrets`, `crypto`, `infra`, `public_api` |
| `change_signal` | Path glob | `schema_migration`, `wire_protocol`, `infra_as_code`, `build_system`, `dependency_bump`, `feature_flag`, `concurrency`, `native_interop`, `release_config` |
| `component` | Path glob | Component name; optional `tier` (1–4), `exposure`, `data_class`, `regimes`, `lifecycle`, `blast_radius` |
| `owner` | Path glob, or the CODEOWNERS path with `import_codeowners: true` | Team or login |
| `policy` | Path glob | `required_tests`, `high_scrutiny`, `perf_critical`, `no_import_from`, `flag_required`, `migration_reversible`, `migration_no_destructive`, `dependency_allowlist`, `dependency_denylist`, `regen_pair` |
| `freeze_window` | Branch glob; `start` and `end` | none |
| `branch_class` | Branch glob | `default`, `release`, `hotfix`, `backport`, `long_lived`, `experimental` |
| `pr_label` | Exact PR label | `priority` (with `level` 0–3), `hotfix`, `security`, `safe` |
| `safe_change` | none | `docs`, `tests`, `formatting`, `comments`, `generated`, `i18n` |
| `author_class` | Login, email domain, branch prefix or trailer | `bot`, `agent`, `maintainer`, `employee`, `external` |
| `identity` | Regex with a `login` or `email` group | `author`, `co_author`, `reviewer`, `lander` |
| `pattern` | Regex on a commit, title, body or branch | `revert`, `bugfix`, `hotfix`, `backport`, `conventional_type`, `security_fix` |
| `link` | Regex with a `ref` group | `pr_ref`, `revert_target`, `cherry_pick_source`, `issue_key`, `external_change_id` |
| `merge_signal` | Actor login, or `*` | `github_merge`, `linked_commit_on_default`, `bot_close_with_commit`, `direct_push` |
| `ci_check` | Check name | `required`, `flaky`, `informational`, `auxiliary` |
| `test_class` | Test id glob | `flaky`, `quarantined`, `slow` |
| `issue_label`, `issue_field` | Issue label or tracker field value | `bug`, `incident`, `regression`, `security`, `not_a_bug` |
| `label_source` | An outcome source | Sample weight `0`–`2` in the organisation's own repository models |
| `stack` | Branch pattern or body marker | `ghstack`, `graphite`, `sapling`, `spr`, `branch_chain` |

Every field, with its allowed values, is in the
[configuration reference](/docs/configuration/reference).

## Priority and conflict resolution

When rules disagree, the higher `priority` wins, then the more specific glob,
then the later rule. Repository rules come after organisation rules, so on a
tie they win.

## How rules compile into fixed model columns

However many rules an organisation writes, the compiler is to reduce them to
one fixed set of columns (`x-riffle-model-columns` in the schema):

| Column | From |
| --- | --- |
| `max_criticality` | 0–3, from `path_tier` and component `tier` |
| `frac_lines_in_critical` | Share of changed lines at tier `critical` |
| `n_components_touched` | Declared components spanned |
| `n_sensitivity_tags` | Distinct `sensitivity` values touched |
| `max_exposure` | 0 internal, 1 partner, 2 external |
| `max_data_class` | 0 public to 3 restricted |
| `regulated_scope_count` | Distinct compliance regimes touched |
| `log_max_blast_radius` | log1p of declared dependents |
| `touches_deprecated` | A touched component is `deprecated` |
| `policy_violations` | Policy rules broken by the diff |
| `required_tests_missing` | A `required_tests` policy fired |
| `in_freeze_window` | Opened inside a freeze window |
| `targets_release_branch` | Base branch is `release` or `hotfix` |
| `author_is_owner` | The author owns a touched path |
| `agent_in_critical` | Agent-authored and `max_criticality` is 3 |
| `label_priority` | 0–3 from a `pr_label` priority; null if unlabelled |
| `is_safe_change_only` | Every changed line is a declared safe change |

Kinds such as `merge_signal`, `issue_field`, `issue_label` and
`label_source` feed the outcome labels instead of the inputs, and `link`
connects pull requests to issues for them; `pattern` feeds both the labels and
the inputs. A repository
that writes no rules gets null in every declared column, never 0. Adding a
column is a schema version bump and a retrain.

## Rules are hashed into `model_version`

The contract says the compiled rules hash is pinned into `model_version`, so
a score always records the rules it was made under. That is not built either:
today `model_version` is the registered model, its version and its variant,
for example `riffle-outcome-setup-g/7/new_repos`.

## What is read today

Of the rules contract, only `model.lifecycle` is in use: how a repository's
own model is retrained, promoted, calibrated and rolled back. It is edited in
the "Model lifecycle" section of the dashboard's Settings page, on the pro plan, and
stored per installation, not read from a file. The health check, the promoter
and the trainer read it. See
[Model lifecycle](/docs/architecture/model-lifecycle).

The other top-level blocks (`sources`, `labels`, `mining`, and the rest of
`model`) are specified in the schema and not read.
