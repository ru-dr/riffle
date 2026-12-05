# 0042: Staging deploys new images automatically

- **Date:** 2026-12-03
- **Status:** Accepted
- **Owners:** #10 Deployment & CI/CD

## Context

After a merge to `main`, `.github/workflows/images.yml` builds each changed service and pushes it to Artifact Registry as `sha-<12 hex>` (tags are immutable). Getting that build into staging then needed a second PR that changed `image.tag` in `infra/k8s/apps/staging/NN-*.yaml`, a review, and another merge before Argo CD rolled it out. Every service change therefore cost two PRs and the time between them, and the deploy PRs carried no decision of their own: the tag was always the newest build of `main`. On 2026-12-03 the owner decided that staging should deploy itself after each merge, with no deploy PR, in about five minutes.

## Decision

- **Argo CD Image Updater** runs in the cluster as the Application `image-updater` (`infra/k8s/apps/staging/17-image-updater.yaml`, wave 3): the official chart `argocd-image-updater` 1.5.0 in namespace `argocd`, requests 50m CPU and 128Mi memory.
- Every service Application with an image (intake, scorer, scorelog-writer, trainer, pr-miner, app-dashboard, app-github, app-installations, outcome-labeler, explainer) carries the label `riffle/auto-deploy: 'true'` and these annotations: `image-list` (alias = the Application's name, the image's repository), `<alias>.update-strategy: newest-build`, `<alias>.allow-tags: regexp:^sha-[0-9a-f]{12}$`, `write-back-method: argocd`, `<alias>.helm.image-name: image.repository` and `<alias>.helm.image-tag: image.tag`. One `ImageUpdater` resource (`staging-services`, `useAnnotations: true`) selects them by the label; chart 1.x needs that resource, the annotations alone do nothing. trainer and explainer (0 replicas) also set `<alias>.force-update: 'true'`.
- It checks every minute (`interval: 1m`). A newer build is written to the Application as the Helm parameters `image.repository` and `image.tag` through the Kubernetes API (write-back `argocd`), not as a git commit. Helm parameters take precedence over `valuesObject`, so the `image.tag` in git is the first and fallback value only.
- **Registry login without a key:** Terraform makes the Google account `riffle-staging-image-updater` (`infra/terraform/envs/staging/09-identity.tf`), bound by Workload Identity to `argocd/argocd-image-updater`, with `roles/artifactregistry.reader` on the `riffle-staging` repository only. The updater's `ext:/scripts/gar-token.sh` asks the GKE metadata server for that account's access token and returns `oauth2accesstoken:<token>`; credentials are fetched again every 30 minutes (`credsexpire: 30m`).
- **The root Application must not undo it:** `riffle-staging-root` (`infra/terraform/envs/staging-bootstrap/main.tf`) ignores `/spec/source/helm/parameters` on `argoproj.io/Application` and syncs with `RespectIgnoreDifferences=true`, so neither self-heal nor a sync of a changed Application file puts git's version of that field back.
- **Argo CD looks at git every 60s** (`timeout.reconciliation: 60s`, jitter 30s, in `infra/terraform/envs/staging-bootstrap/values/argocd.yaml`; the chart's default is 120s plus 60s).
- `images.yml` keeps its layer cache per image (`type=gha`, `mode=max`), so a rebuild redoes only the layers whose inputs changed.
- **Not automated:** the training image (`outcome-training`), whose tag stays in `infra/k8s/platform/training/kustomization.yaml` (`newTag`) and is changed by PR; and any future production environment, which keeps deploy PRs.

## Options not taken

| Option | Why not |
| --- | --- |
| Keep deploy PRs | The owner asked for none; each was a second review of a tag nobody chose |
| Image Updater with git write-back (commits to `main`) | `main` is protected (one review, required checks); a bot would need a bypass, and every build would add a commit |
| A CI step that commits the new tag after the push | Same protection problem, and CI would need write access to the repository |
| Mutable tags (`latest`, `staging`) with a restart | The registry's tags are immutable on purpose; nothing would record which build runs |
| Flux image automation | A second GitOps tool next to Argo CD |
| Configure the images in the `ImageUpdater` resource, not annotations | Puts every service's image in one file away from its Application; the annotations keep each Application self-describing |

## Consequences

- A merge to `main` that changes a service reaches staging in about five minutes: the image build (a few minutes, less with a warm cache), up to one minute for the updater, then the rollout.
- **For staging, git no longer says which build runs.** The running tag is on the Application (`kubectl -n argocd get application <name> -o jsonpath='{.spec.source.helm.parameters}'`, or the Argo CD UI); the tag in the YAML is only where a new or rebuilt Application starts. A rebuilt cluster starts on those tags and the updater moves each service to its newest build within a minute.
- A bad build reaches staging without a reviewer. To hold one back: remove `riffle/auto-deploy` from the Application in git, then remove the parameters or set the tag by hand (`infra/k8s/README.md`, Deploying a service).
- Image and database migration are not ordered: `db-migrate` syncs from git when the root Application next looks (within about a minute), the new image only once it is built. A change whose code needs a new migration usually finds it applied, but nothing guarantees it; migrations stay backwards compatible, as before.
- Argo CD asks GitHub for `main` twice as often. The repository is public and read over HTTPS; no API quota is involved.
- Image Updater has read access to every image in the `riffle-staging` repository and may change any Application in `argocd` (its chart's cluster role); it only changes the labelled ones.
- No product invariant is affected: this changes how images reach staging, not what they do.

## Revisit if

- A production environment is added: it keeps deploy PRs, or this decision is extended by a new ADR.
- A bad build reaches staging and stays there more than once because nobody noticed: add a smoke test or a gate before the updater.
- Image Updater 1.x drops annotation support (`useAnnotations`): move the configuration into the `ImageUpdater` resource.
- The training image needs to follow `main` too.
- A check takes longer than the one-minute interval: `newest-build` reads the build date of every matching tag, and the registry's cleanup policy deletes only untagged images, so the number of `sha-*` tags per image only grows.

## Open

- Whether staging should run a smoke test after each automatic rollout, and who watches it.
