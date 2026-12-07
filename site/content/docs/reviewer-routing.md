Reviewer routing is meant to suggest, or request, reviewers for each pull
request by path, team and availability.

**It is not built.** The keys below are declared in
`contracts/org_config.schema.json`, but no service reads them, and Riffle does
not suggest or request reviewers today. The GitHub App's permissions show it:
Pull requests is read-only (`tools/setup/internal/ghapp/ghapp.go`), so the App
could not request a review even if code asked it to. The band is the only
routing signal today: `senior_recommended` marks the pull requests worth a
senior reviewer's eyes first.

## Suggest versus request

| `reviewer_routing.mode` | Meaning in the schema |
| --- | --- |
| `off` | No routing |
| `suggest` (default) | Suggest reviewers |
| `request` | Request them on the pull request |

`reviewers_per_pr` (1–5, default 1) sets how many are chosen, and
`algorithm` how: `load_balance` (default), `round_robin` or `random`. The
pull request's author is never suggested; the schema marks this as fixed
behaviour, not a setting.

## Using CODEOWNERS

`use_codeowners` (default `true`) is to use the repository's CODEOWNERS file
when choosing reviewers. Separately, an `owner` rule with
`import_codeowners: true` reads ownership from CODEOWNERS for the model's
`author_is_owner` column (see [Rules](/docs/configuration/rules)); that is not
built either.

## Senior reviewers and path groups

```yaml
# .github/riffle.yml
reviewer_routing:
  mode: suggest
  senior_reviewers: ["@your-org/backend-leads"]
  groups:
    - { name: frontend, paths: ["web/**"], reviewers: ["@your-org/frontend"] }
  max_open_reviews_per_reviewer: 5
```

| Key | Meaning | Default |
| --- | --- | --- |
| `senior_reviewers` | Reviewers for `senior_recommended` pull requests, as `@login` or `@org/team` | none |
| `groups` | Up to 50 groups, each with a `name`, path globs and reviewers | none |
| `skip_title_keywords` | Title keywords that skip routing | `wip` |

The same block can be set per component or path inside a monorepo, under
`overrides`, where the most specific match wins.

## Open-review limits and availability

| Key | Meaning | Default |
| --- | --- | --- |
| `reviewer_routing.max_open_reviews_per_reviewer` | Most open reviews per reviewer; null for no limit | null |
| `availability.users_unavailable` | Users or teams currently unavailable | none |
| `availability.timezone` | IANA time zone | `UTC` |
| `availability.working_days` | Days that count as working days | Monday to Friday |
| `availability.working_hours` | `HH:MM-HH:MM` in that time zone | `09:00-17:00` |

`review_targets` (working hours to first review per band: 4, 4 and 8) and
`reminders` are declared in the same file and are not built either.

Routing would only choose who reviews. Riffle never approves, merges or hides
a pull request, and routing settings never change what the model sees.
