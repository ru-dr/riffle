> **No private reporting channel exists yet.** The repository has no
> `SECURITY.md`, and GitHub's private vulnerability reporting is turned off
> for it (checked on 7 December 2026). This page says what to do until that
> changes, and what the maintainers need to add.

## Contact and scope

There is no security email address and no private form. Until one exists:

1. Do not put the details of a vulnerability in a public issue, pull request
   or discussion. The repository is public.
2. Open an issue that says only that you have a security report and asks the
   maintainers for a private way to send it.

In scope is the code in this repository: the services in `services/`, the
contracts, the pipelines, the Terraform and Kubernetes configuration in
`infra/`, and the docs site in `site/`. A problem in your own installation's
setup (its cloud project, secrets or GitHub App) goes to whoever runs that
installation; each installation is self-hosted and run by its operator.

## Response process

None is defined: there is no promised time to acknowledge, assess or fix a
report, and no list of supported versions. Fixes ship like any other change,
through a pull request to `main`; operators pick them up by deploying a new
image tag.

## Disclosure

No disclosure policy or embargo period is defined, and no security advisory
has been published.

## What the maintainers should add

- Turn on private vulnerability reporting in the repository's settings
  (Security, "Private vulnerability reporting"). Reports then arrive as draft
  security advisories, visible only to the reporter and the maintainers.
- Add a `SECURITY.md` at the repository root that points to it and states the
  response times, the supported versions and the disclosure policy. GitHub
  links that file from the repository's Security tab.
- Update this page from that file.
