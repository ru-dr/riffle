# 0031: Dependabot is off; dependencies are bumped by hand

- **Date:** 2026-11-28
- **Status:** Proposed
- **Owners:** #10 Deployment & CI/CD

## Context

Dependabot opened version-update PRs for the site (bun) and GitHub Actions from `.github/dependabot.yml`, and security-update PRs for any manifest with a known advisory. `.github/workflows/dependabot-auto-merge.yml` merged patch and minor bumps once checks passed; majors waited for a person. In practice the PRs piled up: on 2026-11-28 seven Dependabot PRs were waiting: five open and two closed without being merged, one of them with a lockfile that no longer applied once the others merged. The owner decided to stop Dependabot opening PRs. This was done in #150 without an ADR; this records it.

## Decision

- Dependabot opens no pull requests: `.github/dependabot.yml` is removed (no version updates) and Dependabot security updates are disabled in the repository settings.
- `.github/workflows/dependabot-auto-merge.yml` is removed, and the `dependabot/` exemption in `.github/workflows/branch-name.yml` is removed.
- Dependabot alerts stay on, so the Security tab still reports vulnerable dependencies.
- Dependencies are bumped by hand on a `deps/<description>` branch (ADR 0003), one PR per bump or group, through the normal review and CI.

## Options not taken

| Option | Why not |
| --- | --- |
| Keep Dependabot with auto-merge for patch and minor | The PRs still needed attention when lockfiles conflicted or checks failed, and they accumulated |
| Keep only security updates | Still opens PRs; the owner asked for none. Alerts give the same signal without a PR |
| Renovate | A second bot with the same PR load |

## Consequences

- No automatic PRs. A vulnerable or stale dependency is noticed through Dependabot alerts or a person, and fixed with a `deps/` PR.
- ADR 0003's line "Dependabot keeps its own branch names" is replaced by a pointer here.
- `CLAUDE.md` describes Dependabot as off.

## Revisit if

- An alert stays open for more than a month because nobody made the bump.
- The number of manifests (Go, several Python services, bun) grows past what manual bumps keep up with.

## Open

- Who checks the Security tab, and how often.
