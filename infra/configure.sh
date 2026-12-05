#!/usr/bin/env bash
# Fills the __PLACEHOLDER__ values in infra/k8s from infra/config.env, in place.
# Commit the result to the repository Argo CD deploys from.
#
#   infra/configure.sh [config file]    # default: infra/config.env
#   infra/configure.sh --check          # list placeholders still unset
#
# Placeholders are replaced once. IMAGE_TAG can be changed and the script re-run: it rewrites every
# image tag that follows an image in IMAGE_REGISTRY.
set -euo pipefail
cd "$(dirname "$0")"
K8S=k8s

# k8s/platform/gateway/iap is filled only while IAP_ENABLED=true (its client ID would otherwise be set to empty).
skip_iap() { grep -qE '^components:.*iap' "$K8S/platform/gateway/kustomization.yaml" || echo --exclude-dir=iap; }

if [ "${1:-}" = "--check" ]; then
  if grep -rnoE $(skip_iap) '__[A-Z_]+__' "$K8S"; then exit 1; fi
  echo "no placeholders left"; exit 0
fi

CONFIG=${1:-config.env}
[ -f "$CONFIG" ] || { echo "missing $CONFIG: copy config.env.example and fill it in" >&2; exit 2; }
set -a; . "$CONFIG"; set +a

: "${IMAGE_REGISTRY:=${GCP_REGION:-}-docker.pkg.dev/${GCP_PROJECT:-}/riffle-${ENVIRONMENT:-}}"
: "${PUBLIC_DOMAIN:=}"
# HTTPS when PUBLIC_DOMAIN is set: the certificate map from terraform output certificate_map.
: "${CERTMAP_NAME:=riffle-${ENVIRONMENT:-}-certmap}"
[ -z "$PUBLIC_DOMAIN" ] || : "${APP_BASE_URL:=https://$PUBLIC_DOMAIN/app}"
: "${IAP_ENABLED:=false}" "${IAP_OAUTH_CLIENT_ID:=}"
: "${LLM_ENABLED:=false}" "${LLM_PROVIDER:=anthropic}" "${LLM_MODEL:=}" "${LLM_BASE_URL:=}" "${LLM_FALLBACK_MODELS:=}"

required=(REPO_URL GCP_PROJECT GCP_REGION ENVIRONMENT IMAGE_REGISTRY IMAGE_TAG
          GITHUB_APP_ID GITHUB_APP_SLUG GITHUB_CLIENT_ID APP_BASE_URL)
optional=(CERTMAP_NAME IAP_OAUTH_CLIENT_ID LLM_ENABLED LLM_PROVIDER LLM_MODEL LLM_BASE_URL LLM_FALLBACK_MODELS)
for v in "${required[@]}"; do
  [ -n "${!v:-}" ] || { echo "$v is not set in $CONFIG" >&2; exit 2; }
done
case "$ENVIRONMENT" in staging|prod) ;; *) echo "ENVIRONMENT must be staging or prod" >&2; exit 2 ;; esac
if [ -n "$PUBLIC_DOMAIN" ]; then
  case "$PUBLIC_DOMAIN" in *[!a-z0-9.-]*|"") echo "PUBLIC_DOMAIN must be a bare lower-case domain, e.g. riffle.example.com" >&2; exit 2 ;; esac
  case "$APP_BASE_URL" in "https://$PUBLIC_DOMAIN"/*) ;; *) echo "warning: PUBLIC_DOMAIN is set but APP_BASE_URL is not https://$PUBLIC_DOMAIN/..." >&2 ;; esac
fi

case "$IAP_ENABLED" in
  true)
    [ -n "$PUBLIC_DOMAIN" ] || { echo "IAP_ENABLED=true needs PUBLIC_DOMAIN: IAP needs HTTPS (see Admin tools behind IAP in infra/README.md)" >&2; exit 2; }
    [ -n "$IAP_OAUTH_CLIENT_ID" ] || { echo "IAP_ENABLED=true needs IAP_OAUTH_CLIENT_ID" >&2; exit 2; } ;;
  false) ;;
  *) echo "IAP_ENABLED must be true or false" >&2; exit 2 ;;
esac

# Gateway components, rebuilt on every run so switching either off removes it:
# tls (HTTPS listener and HTTP->HTTPS redirect) with a domain, iap (admin tools behind IAP) on top of it.
components=()
[ -z "$PUBLIC_DOMAIN" ] || components+=(tls)
[ "$IAP_ENABLED" != true ] || components+=(iap)
gw=$K8S/platform/gateway/kustomization.yaml
sed -i.bak '/^components:/d' "$gw" && rm -f "$gw.bak"
[ ${#components[@]} -eq 0 ] || { IFS=,; echo "components: [${components[*]}]" >> "$gw"; unset IFS; }

files=$(grep -rlE $(skip_iap) '__[A-Z_]+__|newTag:|tag:' "$K8S" || true)
for f in $files; do
  for v in "${required[@]}" "${optional[@]}"; do
    val=${!v}
    val=${val//\\/\\\\}; val=${val//|/\\|}; val=${val//&/\\&}
    sed -i.bak "s|__${v}__|${val}|g" "$f"
  done
  # Image tags: the line after an image of IMAGE_REGISTRY (Helm values and kustomize images).
  awk -v reg="$IMAGE_REGISTRY/" -v tag="$IMAGE_TAG" '
    prev && /^[[:space:]]*(newTag|tag):/ { sub(/:.*/, ": " tag) }
    { prev = index($0, reg) > 0; print }
  ' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
  rm -f "$f.bak"
done

if left=$(grep -rnoE $(skip_iap) '__[A-Z_]+__' "$K8S"); then
  echo "placeholders left:" >&2; echo "$left" >&2; exit 1
fi
echo "infra/k8s configured for $GCP_PROJECT ($ENVIRONMENT), images $IMAGE_REGISTRY:$IMAGE_TAG, $( [ -n "$PUBLIC_DOMAIN" ] && echo "HTTPS on $PUBLIC_DOMAIN$( [ "$IAP_ENABLED" = true ] && echo ", admin tools behind IAP" )" || echo "HTTP only" )"
