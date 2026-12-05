#!/usr/bin/env bash
# Riffle setup, the bash version kept until the Go port (tools/setup) is verified on a real install.
# Same modes and flags as ./setup.sh; run it as infra/setup/setup-legacy.sh.
#
#
#   ./setup.sh                 ask: cloud (your GCP project) or local (Docker on this machine)
#   ./setup.sh cloud           deploy to Google Cloud: Terraform, secrets, images, Argo CD
#   ./setup.sh local           the local stack: make bootstrap up seed
#   ./setup.sh status          what is done, the saved answers (secrets hidden) and, if reachable, the cluster
#   ./setup.sh destroy         print the teardown commands, in order (runs nothing)
#   ./setup.sh --help          every flag
#
# Answers are kept in .riffle/setup.env (mode 0600, holds secrets) and finished steps in .riffle/state.<mode>, so a
# rerun resumes where the last one stopped. Logs: .riffle/logs/<step>.log. Works with bash 3.2 (macOS) and later.
# Answers are assigned indirectly (printf -v), so ShellCheck cannot see where they are set.
# shellcheck disable=SC2153
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)   # this file is infra/setup/setup-legacy.sh
cd "$ROOT"
VERSION=$(git describe --tags --match 'v[0-9]*' --always --dirty 2>/dev/null || echo unknown)
RIFFLE_DIR=${RIFFLE_DIR:-$ROOT/.riffle}   # answers, state and logs; overridable for tests
ANSWERS_FILE=$RIFFLE_DIR/setup.env
SETUP_DIR=$ROOT/infra/setup
HELPER=$SETUP_DIR/github_app.py
TF=infra/terraform/envs

# ---- options -----------------------------------------------------------------------------------------------------
MODE="" DRY=0 YES=0 FROM="" ANSWERS_IN="" NONINT=0 REUSE=0

usage() {
  cat <<'EOF'
Usage: ./setup.sh [cloud|local|status|destroy] [options]

Modes
  cloud        Deploy Riffle to your Google Cloud project, deployed by Argo CD from your fork
  local        Run the local stack with Docker (make bootstrap up seed)
  status       Show finished steps, saved answers (secrets hidden) and the cluster's applications
  destroy      Print the teardown commands for a cloud installation, in order (runs nothing)
  (none)       Ask cloud or local

Options
  --answers FILE   Non-interactive: read every answer from an env file (see infra/setup/answers.example.env);
                   fails listing the answers that are missing or invalid
  --dry-run        Print every command instead of running it; changes nothing outside .riffle/
  --yes, -y        Do not ask before terraform apply, git push or gh variable set
  --resume         Skip finished steps (the default)
  --from STEP      Start at STEP and rerun every step after it, even if finished
  --help, -h       This text

Cloud steps (for --from)
  preflight project apis state-bucket config platform github-app secrets webhook
  repo-vars images manifests push credentials argocd verify
Local steps
  local-tools local-env local-bootstrap local-up local-seed

Files (all gitignored)
  .riffle/setup.env          your answers, including secrets (0600)
  .riffle/github-app.*       the GitHub App's credentials when created by this script (0600)
  .riffle/state.<mode>       finished steps
  .riffle/logs/<step>.log    what each step ran and printed
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    cloud|local|status|destroy) MODE=$1 ;;
    --dry-run) DRY=1 ;;
    --yes|-y) YES=1 ;;
    --resume) ;;
    --from) [ $# -ge 2 ] || { echo "--from needs a step" >&2; exit 2; }; FROM=$2; shift ;;
    --from=*) FROM=${1#--from=} ;;
    --answers) [ $# -ge 2 ] || { echo "--answers needs a file" >&2; exit 2; }; ANSWERS_IN=$2; shift ;;
    --answers=*) ANSWERS_IN=${1#--answers=} ;;
    --help|-h) usage; exit 0 ;;
    *) echo "unknown argument: $1 (see ./setup.sh --help)" >&2; exit 2 ;;
  esac
  shift
done
if [ -n "$ANSWERS_IN" ]; then
  [ -f "$ANSWERS_IN" ] || { echo "answers file not found: $ANSWERS_IN" >&2; exit 2; }
  NONINT=1
fi

# ---- terminal: colours, gum, symbols -----------------------------------------------------------------------------
TTY=0; [ -t 0 ] && [ -t 1 ] && TTY=1
COLOR=0; [ "$TTY" = 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != dumb ] && COLOR=1
# GUM_UI: gum draws boxes, tables and spinners (any colour terminal); GUM: gum also asks the questions.
GUM_UI=0; [ "$COLOR" = 1 ] && command -v gum >/dev/null 2>&1 && GUM_UI=1
GUM=0; [ "$GUM_UI" = 1 ] && [ "$NONINT" = 0 ] && GUM=1
if [ "$COLOR" = 1 ]; then
  S_OK="✓" S_RUN="…" S_FAIL="✗" S_SKIP="-" S_TODO="○" S_DOT="•"
else
  S_OK="[ok]" S_RUN="[..]" S_FAIL="[FAIL]" S_SKIP="[skip]" S_TODO="[  ]" S_DOT="-"
fi

c() { # c <style> <text>
  if [ "$COLOR" = 0 ]; then printf '%s' "$2"; return; fi
  local code
  case "$1" in
    accent) code='38;5;212' ;; ok) code='32' ;; warn) code='33' ;; err) code='31' ;;
    dim) code='2' ;; bold) code='1' ;; info) code='36' ;; *) code='0' ;;
  esac
  printf '\033[%sm%s\033[0m' "$code" "$2"
}
say()  { printf '%s\n' "$*"; }
info() { printf '%s %s\n' "$(c dim "$S_DOT")" "$*"; }
okay() { printf '%s %s\n' "$(c ok "$S_OK")" "$*"; }
warn() { printf '%s %s\n' "$(c warn '!')" "$*" >&2; }
die()  { printf '%s %s\n' "$(c err "$S_FAIL")" "$*" >&2; exit 1; }
section() { printf '\n%s\n' "$(c bold "$*")"; }
PENDING_SECTION=""
section_q() { PENDING_SECTION=$1; }   # a heading printed only once a question in it is actually asked
flush_section() { if [ -n "$PENDING_SECTION" ]; then section "$PENDING_SECTION" >&2; PENDING_SECTION=""; fi; }

banner() {
  local lines=(
    ' ____  ___ _____ _____ _     _____'
    '|  _ \|_ _|  ___|  ___| |   | ____|'
    '| |_) || || |_  | |_  | |   |  _|'
    '|  _ < | ||  _| |  _| | |___| |___'
    '|_| \_\___|_|   |_|   |_____|_____|'
  )
  local colours=(219 213 212 207 201) i
  say ""
  for i in 0 1 2 3 4; do
    if [ "$COLOR" = 1 ]; then printf '  \033[1;38;5;%sm%s\033[0m\n' "${colours[$i]}" "${lines[$i]}"
    else printf '  %s\n' "${lines[$i]}"; fi
  done
  printf '  %s  %s\n\n' "$(c bold 'Self-hosted PR risk ranking')" "$(c dim "version $VERSION")"
  if [ "$TTY" = 1 ] && [ "$GUM" = 0 ] && [ "$NONINT" = 0 ] && ! command -v gum >/dev/null 2>&1; then
    info "$(c dim "Tip: install gum for a nicer interface ($(gum_hint)).")"
  fi
}

visible_len() { # length without ANSI colour codes
  local s; s=$(printf '%s' "$1" | sed $'s/\033\\[[0-9;]*m//g'); printf '%s' "${#s}"
}

box() { # box <line>...
  if [ "$GUM_UI" = 1 ]; then
    gum style --border rounded --border-foreground 212 --padding "0 2" --margin "0 0" "$@"
  elif [ "$COLOR" = 1 ]; then
    local l w=0 n bar=""
    for l in "$@"; do n=$(visible_len "$l"); [ "$n" -gt "$w" ] && w=$n; done
    for ((n = 0; n < w + 4; n++)); do bar="$bar─"; done
    say "$(c accent "╭${bar}╮")"
    for l in "$@"; do
      n=$(visible_len "$l")
      printf '%s  %s%*s  %s\n' "$(c accent '│')" "$l" "$((w - n))" "" "$(c accent '│')"
    done
    say "$(c accent "╰${bar}╯")"
  else
    local l; say "+---"
    for l in "$@"; do printf '| %s\n' "$l"; done
    say "+---"
  fi
}

# ---- prompts -----------------------------------------------------------------------------------------------------
prompt() { # prompt <question> <default> [secret] -> stdout
  local q=$1 def=$2 secret=${3:-} val
  flush_section
  if [ "$GUM" = 1 ]; then
    if [ -n "$secret" ]; then
      val=$(gum input --password --header "$q" --placeholder "${def:+(saved; Enter keeps it)}") || exit 130
      [ -z "$val" ] && val=$def
    else
      val=$(gum input --header "$q" --value "$def" --char-limit 0) || exit 130
    fi
    local shown=$val; [ -n "$secret" ] && shown="(hidden)"
    printf '%s %s %s\n' "$(c accent '?')" "$q" "$(c dim "$shown")" >&2
  else
    if [ -n "$secret" ]; then
      printf '%s %s%s: ' "$(c accent '?')" "$q" "$(c dim "${def:+ [saved]}")" >&2
      IFS= read -rs val || exit 130; printf '\n' >&2
    else
      printf '%s %s%s: ' "$(c accent '?')" "$q" "$(c dim "${def:+ [$def]}")" >&2
      IFS= read -r val || exit 130
    fi
    [ -z "$val" ] && val=$def
  fi
  printf '%s' "$val"
}

MISSING=""
NL=$'\n'
VERR=""
setvar() { printf -v "$1" '%s' "$2"; }

ask() { # ask <VAR> <question> <default> <validator> [secret]
  local var=$1 q=$2 def=$3 check=$4 secret=${5:-} cur=${!1} val
  if [ -n "$cur" ] && { [ "$NONINT" = 1 ] || [ "$REUSE" = 1 ]; }; then
    if "$check" "$cur"; then return 0; fi
    if [ "$NONINT" = 1 ]; then MISSING="$MISSING$NL  $var: $VERR"; return 0; fi
    warn "saved $var is not valid: $VERR"
  fi
  if [ "$NONINT" = 1 ]; then
    if "$check" "$def"; then setvar "$var" "$def"; else MISSING="$MISSING$NL  $var: missing ($VERR)"; fi
    return 0
  fi
  [ -n "$cur" ] && def=$cur
  while :; do
    val=$(prompt "$q" "$def" "$secret")
    if "$check" "$val"; then setvar "$var" "$val"; return 0; fi
    warn "$VERR"
  done
}

choose() { # choose <VAR> <question> <default> <option>...
  local var=$1 q=$2 def=$3 cur=${!1} val o n i
  shift 3
  if [ -n "$cur" ] && { [ "$NONINT" = 1 ] || [ "$REUSE" = 1 ]; }; then
    for o in "$@"; do [ "$o" = "$cur" ] && return 0; done
    if [ "$NONINT" = 1 ]; then MISSING="$MISSING$NL  $var: one of $*"; return 0; fi
  fi
  if [ "$NONINT" = 1 ]; then setvar "$var" "$def"; return 0; fi
  [ -n "$cur" ] && def=$cur
  flush_section
  if [ "$GUM" = 1 ]; then
    val=$(gum choose --header "$q" --selected "$def" "$@") || exit 130
    printf '%s %s %s\n' "$(c accent '?')" "$q" "$(c dim "$val")" >&2
    setvar "$var" "$val"; return 0
  fi
  while :; do
    printf '%s %s\n' "$(c accent '?')" "$q" >&2
    i=1; for o in "$@"; do printf '    %d) %s%s\n' "$i" "$o" "$([ "$o" = "$def" ] && c dim ' (default)')" >&2; i=$((i + 1)); done
    printf '  choice %s: ' "$(c dim "[$def]")" >&2
    IFS= read -r n || exit 130
    [ -z "$n" ] && { setvar "$var" "$def"; return 0; }
    i=1; for o in "$@"; do
      if [ "$n" = "$i" ] || [ "$n" = "$o" ]; then setvar "$var" "$o"; return 0; fi
      i=$((i + 1))
    done
    warn "pick a number from the list"
  done
}

yesno() { choose "$1" "$2" "$3" yes no; }

confirm() { # confirm <question>: 0 = yes
  if [ "$DRY" = 1 ]; then info "$(c dim "(dry run) would ask: $1")"; return 0; fi
  if [ "$YES" = 1 ]; then info "$1 yes (--yes)"; return 0; fi
  [ "$TTY" = 1 ] || die "needs confirmation: $1 (pass --yes to run unattended)"
  if [ "$GUM" = 1 ]; then gum confirm --default=false "$1"; return; fi
  local a; printf '%s %s %s ' "$(c accent '?')" "$1" "$(c dim '[y/N]')" >&2
  IFS= read -r a || exit 130
  case "$a" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

pause() { # pause <message>: wait for Enter (interactive only)
  if [ "$DRY" = 1 ] || [ "$YES" = 1 ] || [ "$TTY" = 0 ]; then return 0; fi
  printf '%s %s ' "$(c accent '>')" "$1" >&2; read -r _ || exit 130
}

# ---- validators (set VERR, return 1 when invalid) ----------------------------------------------------------------
re() { [[ $1 =~ $2 ]]; }
v_project() { re "$1" '^[a-z][a-z0-9-]{4,28}[a-z0-9]$' || { VERR="a project id: 6-30 lowercase letters, digits, hyphens"; return 1; }; }
v_region()  { re "$1" '^[a-z]+-[a-z]+[0-9]+$' || { VERR="a region such as us-central1 or europe-west1"; return 1; }; }
v_env()     { case "$1" in staging|prod) ;; *) VERR="staging or prod"; return 1 ;; esac; }
v_bucket()  { re "$1" '^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$' || { VERR="a bucket name: 3-63 lowercase letters, digits, . _ -"; return 1; }; }
v_repo()    { re "$1" '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || { VERR="owner/name of your fork on GitHub"; return 1; }; }
v_branch()  { case "$1" in main|dev) ;; *) VERR="main or dev (the images workflow pushes images only from these)"; return 1 ;; esac; }
v_host_opt() { [ -z "$1" ] || re "$1" '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$' \
  || { VERR="a hostname such as riffle.example.com (no http://), or empty"; return 1; }; }
v_emails_opt() { [ -z "$1" ] || re "$1" '^[^@, ]+@[^@, ]+(,[^@, ]+@[^@, ]+)*$' \
  || { VERR="comma-separated email addresses, or empty"; return 1; }; }
v_owner_opt() { [ -z "$1" ] || re "$1" '^[A-Za-z0-9-]+$' || { VERR="a GitHub organisation login, or empty"; return 1; }; }
v_app_name() { re "$1" '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,33}$' || { VERR="1-34 characters: letters, digits, space . _ -"; return 1; }; }
v_app_id()  { re "$1" '^[0-9]+$' || { VERR="the App ID, a number (App settings > General)"; return 1; }; }
v_slug()    { re "$1" '^[a-z0-9][a-z0-9-]*$' || { VERR="the App's URL name (github.com/apps/<slug>)"; return 1; }; }
v_client_id() { re "$1" '^[A-Za-z0-9._-]{8,}$' || { VERR="the Client ID (App settings > General)"; return 1; }; }
v_secret()  { re "$1" "^[^'[:space:]]+$" || { VERR="must not be empty, contain spaces or quotes"; return 1; }; }
v_pem() {
  [ -f "$1" ] || { VERR="no such file: $1"; return 1; }
  grep -q 'BEGIN .*PRIVATE KEY' "$1" || { VERR="$1 is not a PEM private key"; return 1; }
}
v_model()   { re "$1" "^[^'[:space:]]+$" || { VERR="a model name, no spaces"; return 1; }; }
v_models_opt() { [ -z "$1" ] || re "$1" "^[^'[:space:]]+$" || { VERR="comma-separated model names, no spaces"; return 1; }; }
v_url()     { re "$1" "^https?://[^'[:space:]]+$" || { VERR="an http(s) URL"; return 1; }; }
v_tag()     { re "$1" '^sha-[0-9a-f]{12}$' || { VERR="an image tag: sha-<12 hex characters>"; return 1; }; }
v_port()    { re "$1" '^[0-9]{4,5}$' || { VERR="a port number"; return 1; }; }

# ---- answers -----------------------------------------------------------------------------------------------------
KEYS="GCP_PROJECT GCP_REGION ENVIRONMENT STATE_BUCKET PROTECT HIGH_AVAILABILITY ALERT_EMAILS GITHUB_REPO
ARGO_REVISION PUBLIC_HOST GITHUB_APP_MODE GITHUB_APP_OWNER GITHUB_APP_NAME MANIFEST_PORT GITHUB_APP_ID GITHUB_APP_SLUG
GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET GITHUB_APP_PRIVATE_KEY_FILE GITHUB_APP_HTML_URL
LLM_ENABLED LLM_PROVIDER LLM_MODEL LLM_BASE_URL LLM_FALLBACK_MODELS LLM_API_KEY IMAGE_TAG IMAGES_RUN_ID"
KEYS_LINE=$(printf '%s' "$KEYS" | tr '\n' ' ')
SECRET_KEYS=" GITHUB_CLIENT_SECRET LLM_API_KEY "
for k in $KEYS; do setvar "$k" ""; done

load_env_file() { # KEY=value lines; only known keys; quotes stripped. Never sourced.
  local line key val
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    re "$line" '^[A-Z][A-Z0-9_]*=' || { warn "ignored line in $1: ${line%%=*}"; continue; }
    key=${line%%=*}; val=${line#*=}
    case "$val" in \'*\') val=${val#\'}; val=${val%\'} ;; \"*\") val=${val#\"}; val=${val%\"} ;; esac
    case " $KEYS_LINE " in
      *" $key "*) setvar "$key" "$val" ;;
      *) warn "unknown answer $key in $1 (ignored)" ;;
    esac
  done < "$1"
}

save_answers() {
  [ "$DRY" = 1 ] && return 0
  mkdir -p "$RIFFLE_DIR"; chmod 700 "$RIFFLE_DIR"
  local k v tmp=$ANSWERS_FILE.tmp
  for k in $KEYS; do
    v=${!k}
    case "$v" in *"'"*|*$'\n'*) die "$k contains a quote or a newline" ;; esac
  done
  (
    umask 077
    {
      echo "# Riffle setup answers, written by ./setup.sh. HOLDS SECRETS: keep it private (mode 0600, gitignored)."
      echo "# Reuse it on another machine with ./setup.sh cloud --answers <this file>."
      for k in $KEYS; do
        v=${!k}
        [ -n "$v" ] || continue
        printf "%s='%s'\n" "$k" "$v"
      done
    } > "$tmp"
  )
  mv "$tmp" "$ANSWERS_FILE"; chmod 600 "$ANSWERS_FILE"
}

origin_repo() {
  local url; url=$(git remote get-url origin 2>/dev/null) || return 0
  printf '%s' "$url" | sed -E 's#^(https://([^@/]+@)?|ssh://git@|git@)github\.com[:/]##; s#\.git$##; s#/$##'
}

# ---- running commands --------------------------------------------------------------------------------------------
CUR_STEP=setup
LOG=/dev/null
TMPD=""
cleanup() { [ -n "$TMPD" ] && rm -rf "$TMPD"; return 0; }
trap cleanup EXIT
trap 'printf "\n"; warn "interrupted; run ./setup.sh ${MODE:-} again to resume"; exit 130' INT TERM

mktmp() { # mktmp <VAR>: a private temp file for a secret, removed on exit
  if [ -z "$TMPD" ]; then TMPD=$(mktemp -d "${TMPDIR:-/tmp}/riffle-setup.XXXXXX"); chmod 700 "$TMPD"; fi
  local f; f=$(mktemp "$TMPD/s.XXXXXX"); chmod 600 "$f"; setvar "$1" "$f"
}

quote_cmd() { local out="" a; for a in "$@"; do out="$out$(printf '%q' "$a") "; done; printf '%s' "${out% }"; }
show_cmd() { # in a terminal, long commands wrap with a hanging indent under the command
  if [ "$TTY" = 0 ] || [ "$COLOR" = 0 ]; then printf '  $ %s\n' "$*"; return; fi
  local w=${COLUMNS:-}
  [ -n "$w" ] || w=$(tput cols 2>/dev/null || echo 100)
  [ "$w" -ge 40 ] 2>/dev/null || w=100
  printf '%s\n' "$*" | fold -s -w $((w - 7)) | awk -v d="$(c dim '$')" '{ print (NR == 1 ? "  " d " " : "      ") $0 }'
}
logline() { [ "$DRY" = 1 ] || printf '%s\n' "$*" >> "$LOG"; }

fail() {
  printf '%s %s\n' "$(c err "$S_FAIL")" "$(c err "$1 failed")" >&2
  if [ -f "$LOG" ]; then
    say "$(c dim "  last lines of ${LOG#"$ROOT"/}:")" >&2
    tail -n 25 "$LOG" | sed 's/^/    /' >&2
  fi
  if [ -n "$STEPS" ]; then say "" >&2; show_plan "$CUR_STEP" >&2; fi
  say "" >&2
  say "  Fix the cause, then resume with:  $(c bold "./setup.sh $MODE${ANSWERS_IN:+ --answers $ANSWERS_IN}")" >&2
  say "  Or rerun from this step:          $(c bold "./setup.sh $MODE --from $CUR_STEP")" >&2
  exit 1
}

# shellcheck disable=SC1003,SC2016  # a literal backslash frame; the inner bash expands "$@" itself
spin() { # spin <title> <cmd>...: output to $LOG; stdin from $RIFFLE_IN (default /dev/null)
  local title=$1 rc=0 pid i=0 frames='|/-\'
  shift
  export RIFFLE_LOG=$LOG RIFFLE_IN=${RIFFLE_IN:-/dev/null}
  if [ "$GUM_UI" = 1 ]; then
    gum spin --spinner dot --title " $title" -- bash -c '"$@" <"$RIFFLE_IN" >>"$RIFFLE_LOG" 2>&1' riffle "$@" || rc=$?
  elif [ "$TTY" = 1 ]; then
    "$@" <"$RIFFLE_IN" >>"$LOG" 2>&1 &
    pid=$!
    while kill -0 "$pid" 2>/dev/null; do
      printf '\r  %s %s ' "$(c accent "${frames:$((i % 4)):1}")" "$title" >&2; i=$((i + 1)); sleep 0.2
    done
    if wait "$pid"; then rc=0; else rc=$?; fi
    printf '\r\033[K' >&2
  else
    printf '  %s ...\n' "$title"
    "$@" <"$RIFFLE_IN" >>"$LOG" 2>&1 || rc=$?
  fi
  unset RIFFLE_IN
  return "$rc"
}

x() { # x <title> <cmd>...: run with a spinner, logged; on failure show the log tail and stop
  local title=$1; shift
  if [ "$DRY" = 1 ]; then show_cmd "$(quote_cmd "$@")"; return 0; fi
  logline "\$ $(quote_cmd "$@")"
  spin "$title" "$@" || fail "$title"
  printf '  %s %s\n' "$(c ok "$S_OK")" "$title"
}

run_fg() { # run_fg <cmd>...: interactive command in the foreground (not logged)
  if [ "$DRY" = 1 ]; then show_cmd "$(quote_cmd "$@")"; return 0; fi
  show_cmd "$(quote_cmd "$@")"
  "$@"
}

cap() { # cap <VAR> <dry-run placeholder> <cmd>...: capture stdout (stderr to the log)
  local var=$1 ph=$2 out; shift 2
  if [ "$DRY" = 1 ]; then show_cmd "$(quote_cmd "$@")"; setvar "$var" "$ph"; return 0; fi
  logline "\$ $(quote_cmd "$@")"
  out=$("$@" 2>>"$LOG") || return 1
  setvar "$var" "$out"
}

write_file() { # write_file <path> <mode>; content on stdin (never secrets)
  local path=$1 mode=$2 content
  content=$(cat)
  if [ "$DRY" = 1 ]; then
    show_cmd "write $path"; printf '%s\n' "$content" | sed 's/^/      /'; return 0
  fi
  mkdir -p "$(dirname "$path")"
  printf '%s\n' "$content" > "$path"; chmod "$mode" "$path"
  printf '  %s wrote %s\n' "$(c ok "$S_OK")" "${path#"$ROOT"/}"
}

# ---- steps -------------------------------------------------------------------------------------------------------
CLOUD_STEPS="preflight project apis state-bucket config platform github-app secrets webhook repo-vars images manifests push credentials argocd verify"
LOCAL_STEPS="local-tools local-env local-bootstrap local-up local-seed"
ALWAYS=" preflight config verify local-tools "
STEPS=""
STATE=""

step_title() {
  case "$1" in
    preflight) echo "Tools and sign-in" ;;
    project) echo "GCP project and billing" ;;
    apis) echo "Google Cloud APIs" ;;
    state-bucket) echo "Terraform state bucket" ;;
    config) echo "Terraform settings" ;;
    platform) echo "Platform: Terraform (about 25 minutes)" ;;
    github-app) echo "GitHub App" ;;
    secrets) echo "Secret Manager values" ;;
    webhook) echo "App webhook URL and secret" ;;
    repo-vars) echo "GitHub repository variables" ;;
    images) echo "Service images (about 20 minutes)" ;;
    manifests) echo "Kubernetes manifests" ;;
    push) echo "Push the manifests to your fork" ;;
    credentials) echo "Cluster credentials" ;;
    argocd) echo "Argo CD: Terraform (about 10 minutes)" ;;
    verify) echo "Health check" ;;
    local-tools) echo "Tools" ;;
    local-env) echo "Local settings (.env)" ;;
    local-bootstrap) echo "Dependencies (make bootstrap)" ;;
    local-up) echo "Local stack (make up)" ;;
    local-seed) echo "Fixture data (make seed)" ;;
  esac
}

is_done() { [ -f "$STATE" ] && grep -qx "$1" "$STATE"; }
mark_done() { [ "$DRY" = 1 ] && return 0; is_done "$1" || echo "$1" >> "$STATE"; }
# shellcheck disable=SC2086  # STEPS is a space-separated list
step_count() { set -- $STEPS; echo $#; }
step_index() { local i=1 s; for s in $STEPS; do [ "$s" = "$1" ] && { echo "$i"; return; }; i=$((i + 1)); done; echo 0; }

show_plan() { # show_plan [failed step]
  local s n=1 total mark failed=${1:-}
  total=$(step_count)
  for s in $STEPS; do
    if [ "$s" = "$failed" ]; then mark=$(c err "$S_FAIL")
    elif is_done "$s"; then mark=$(c ok "$S_OK"); else mark=$(c dim "$S_TODO"); fi
    printf '  %s %s %s\n' "$mark" "$(c dim "[$n/$total]")" "$(step_title "$s")"
    n=$((n + 1))
  done
}

PAST_FROM=1
run_step() {
  local s=$1 n total t0 fn
  n=$(step_index "$s"); total=$(step_count)
  [ -n "$FROM" ] && [ "$s" = "$FROM" ] && PAST_FROM=1
  if [ "$PAST_FROM" = 0 ] && [ "$s" != config ]; then
    printf '%s %s %s\n' "$(c dim "$S_SKIP")" "$(c dim "[$n/$total]")" "$(c dim "$(step_title "$s") (before --from)")"; return 0
  fi
  if [ -z "$FROM" ] && is_done "$s" && [[ $ALWAYS != *" $s "* ]]; then
    printf '%s %s %s\n' "$(c ok "$S_OK")" "$(c dim "[$n/$total]")" "$(step_title "$s") $(c dim '(done)')"; return 0
  fi
  CUR_STEP=$s
  if [ "$DRY" = 1 ]; then LOG=/dev/null; else mkdir -p "$RIFFLE_DIR/logs"; LOG=$RIFFLE_DIR/logs/$s.log; : > "$LOG"; fi
  printf '\n%s %s %s\n' "$(c accent "$S_RUN")" "$(c accent "[$n/$total]")" "$(c bold "$(step_title "$s")")"
  t0=$SECONDS
  fn="step_$(printf '%s' "$s" | tr '-' '_')"
  "$fn"
  mark_done "$s"
  printf '%s %s %s %s\n' "$(c ok "$S_OK")" "$(c dim "[$n/$total]")" "$(step_title "$s")" "$(c dim "($((SECONDS - t0))s)")"
}

check_from() {
  [ -z "$FROM" ] || [[ " $STEPS " == *" $FROM "* ]] || die "unknown step for --from: $FROM (steps: $STEPS)"
}

# ---- tools -------------------------------------------------------------------------------------------------------
OS=$(uname -s)
gum_hint() { if [ "$OS" = Darwin ]; then echo "brew install gum"; else echo "https://github.com/charmbracelet/gum#installation"; fi; }

hint() {
  local mac=""; [ "$OS" = Darwin ] && mac=1
  case "$1" in
    git) [ -n "$mac" ] && echo "xcode-select --install" || echo "your package manager: apt install git / dnf install git" ;;
    gcloud) [ -n "$mac" ] && echo "brew install --cask google-cloud-sdk" || echo "https://cloud.google.com/sdk/docs/install" ;;
    gke-gcloud-auth-plugin) echo "gcloud components install gke-gcloud-auth-plugin (or the google-cloud-cli-gke-gcloud-auth-plugin package)" ;;
    terraform) [ -n "$mac" ] && echo "brew install hashicorp/tap/terraform" || echo "https://developer.hashicorp.com/terraform/install" ;;
    kubectl) [ -n "$mac" ] && echo "brew install kubectl" || echo "gcloud components install kubectl, or https://kubernetes.io/docs/tasks/tools/" ;;
    gh) [ -n "$mac" ] && echo "brew install gh" || echo "https://cli.github.com" ;;
    python3) [ -n "$mac" ] && echo "brew install python@3.12" || echo "your package manager: apt install python3 / dnf install python3" ;;
    openssl) [ -n "$mac" ] && echo "brew install openssl" || echo "your package manager: apt install openssl" ;;
    make) [ -n "$mac" ] && echo "xcode-select --install" || echo "your package manager: apt install make" ;;
    docker) echo "Docker with Compose v2: https://docs.docker.com/engine/install/ (or Podman with podman compose)" ;;
    go) [ -n "$mac" ] && echo "brew install go" || echo "https://go.dev/dl/" ;;
    bun) echo "curl -fsSL https://bun.sh/install | bash" ;;
    curl) echo "your package manager" ;;
    uv) echo "curl -LsSf https://astral.sh/uv/install.sh | sh" ;;
  esac
}

tool_version() {
  local out
  case "$1" in
    gcloud) out=$(gcloud version 2>/dev/null | head -n 1) ;;
    terraform) out=$(terraform version 2>/dev/null | head -n 1) ;;
    kubectl) out=$(kubectl version --client 2>/dev/null | head -n 1) ;;
    openssl) out=$(openssl version 2>/dev/null) ;;
    go) out=$(go version 2>/dev/null) ;;
    docker) out=$(docker compose version 2>/dev/null) ;;
    *) out=$("$1" --version 2>/dev/null | head -n 1) ;;
  esac
  printf '%s' "$out" | grep -Eo '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -n 1
}

ver_ge() { # ver_ge <have> <need>
  local IFS=. i; local -a have need
  read -r -a have <<<"$1"; read -r -a need <<<"$2"
  for i in 0 1 2; do
    if [ "${have[$i]:-0}" -gt "${need[$i]:-0}" ]; then return 0; fi
    if [ "${have[$i]:-0}" -lt "${need[$i]:-0}" ]; then return 1; fi
  done
  return 0
}

TOOLS_BAD=0
need() { # need <tool> <min version or -> <required|optional> [purpose]
  local t=$1 min=$2 req=$3 why=${4:-} v
  if ! command -v "$t" >/dev/null 2>&1; then
    if [ "$req" = optional ]; then
      warn "$t not found (optional${why:+: $why}). Install: $(hint "$t")"
    else
      printf '  %s %-24s %s\n' "$(c err "$S_FAIL")" "$t" "missing. Install: $(hint "$t")" >&2; TOOLS_BAD=1
    fi
    return 0
  fi
  v=$(tool_version "$t")
  if [ "$min" != - ] && [ -n "$v" ] && ! ver_ge "$v" "$min"; then
    printf '  %s %-24s %s\n' "$(c err "$S_FAIL")" "$t $v" "needs >= $min. Upgrade: $(hint "$t")" >&2
    [ "$req" = optional ] || TOOLS_BAD=1
    return 0
  fi
  printf '  %s %-24s %s\n' "$(c ok "$S_OK")" "$t" "$(c dim "${v:-found}")"
}

tools_verdict() {
  [ "$TOOLS_BAD" = 0 ] && return 0
  if [ "$DRY" = 1 ]; then warn "missing tools (dry run continues)"; return 0; fi
  die "install the missing tools above, then run ./setup.sh $MODE again"
}

have() { command -v "$1" >/dev/null 2>&1; }

gh_ready() { have gh && gh auth status >/dev/null 2>&1; }

# ---- cloud: questions --------------------------------------------------------------------------------------------
verify_project() { # 0 when the project exists and has billing
  local id billing
  if ! cap id "$GCP_PROJECT" gcloud projects describe "$GCP_PROJECT" --format='value(projectId)' || [ -z "$id" ]; then
    VERR="project $GCP_PROJECT not found, or you cannot see it (create it at https://console.cloud.google.com/projectcreate)"
    return 1
  fi
  if cap billing True gcloud billing projects describe "$GCP_PROJECT" --format='value(billingEnabled)'; then
    if [ "$billing" != True ]; then
      VERR="billing is not enabled on $GCP_PROJECT: https://console.cloud.google.com/billing/linkedaccount?project=$GCP_PROJECT"
      return 1
    fi
  else
    warn "could not read billing for $GCP_PROJECT (needs the Cloud Billing API); Terraform will fail without billing"
  fi
  return 0
}

questions_cloud() {
  local def_project="" def_app=""
  if [ "$NONINT" = 0 ] && have gcloud; then def_project=$(gcloud config get-value project 2>/dev/null || true); fi

  section_q "Google Cloud"
  while :; do
    ask GCP_PROJECT "GCP project id (must exist, with billing)" "$def_project" v_project
    [ "$NONINT" = 1 ] || [ -z "$GCP_PROJECT" ] && break
    if verify_project; then okay "project $GCP_PROJECT, billing on"; break; fi
    warn "$VERR"; REUSE=0; def_project=$GCP_PROJECT; GCP_PROJECT=""
  done
  ask GCP_REGION "Region" us-central1 v_region
  choose ENVIRONMENT "Environment (resources are named riffle-<environment>-*)" prod prod staging
  ask STATE_BUCKET "Terraform state bucket (created if missing)" "${GCP_PROJECT:-project}-riffle-tfstate" v_bucket
  yesno PROTECT "Protect the database, Redis, buckets and cluster from deletion?" "$([ "$ENVIRONMENT" = prod ] && echo yes || echo no)"
  yesno HIGH_AVAILABILITY "High availability: Cloud SQL standby and Redis replica in a second zone (roughly doubles their cost)?" no
  ask ALERT_EMAILS "Alert email addresses, comma-separated (optional)" "" v_emails_opt

  section_q "GitHub"
  ask GITHUB_REPO "Your fork, owner/name (Argo CD deploys from it)" "$(origin_repo)" v_repo
  ask ARGO_REVISION "Branch Argo CD follows and the images are built from (main or dev)" main v_branch
  ask PUBLIC_HOST "Public hostname pointed at Riffle (optional; empty uses the load balancer IP)" "" v_host_opt
  choose GITHUB_APP_MODE "GitHub App: create it from a manifest in your browser, or enter an existing App" manifest manifest manual
  if [ "$GITHUB_APP_MODE" = manifest ]; then
    ask GITHUB_APP_OWNER "Organisation that owns the App (empty: your personal account)" "" v_owner_opt
    def_app="riffle-$(printf '%s' "$GCP_PROJECT" | cut -c1-19)-$ENVIRONMENT"
    ask GITHUB_APP_NAME "App name (unique on GitHub)" "$def_app" v_app_name
    ask MANIFEST_PORT "Local port for the browser callback" 8765 v_port
  else
    [ "$NONINT" = 1 ] || { flush_section; print_manual_app_settings; }
    ask GITHUB_APP_ID "App ID" "" v_app_id
    ask GITHUB_APP_SLUG "App slug (github.com/apps/<slug>)" "" v_slug
    ask GITHUB_CLIENT_ID "Client ID" "" v_client_id
    ask GITHUB_CLIENT_SECRET "Client secret" "" v_secret secret
    ask GITHUB_APP_PRIVATE_KEY_FILE "Path to the App's private key (.pem)" "" v_pem
    [ ! -f "$GITHUB_APP_PRIVATE_KEY_FILE" ] || GITHUB_APP_PRIVATE_KEY_FILE=$(cd "$(dirname "$GITHUB_APP_PRIVATE_KEY_FILE")" && pwd)/$(basename "$GITHUB_APP_PRIVATE_KEY_FILE")
  fi

  section_q "AI summary (optional)"
  yesno LLM_ENABLED "Turn on the LLM explainer? It sends PR diffs to the provider you choose" no
  if [ "$LLM_ENABLED" = yes ]; then
    choose LLM_PROVIDER "Provider" anthropic anthropic openai_compatible
    if [ "$LLM_PROVIDER" = openai_compatible ]; then
      ask LLM_BASE_URL "Base URL of the OpenAI-compatible API" "" v_url
      ask LLM_MODEL "Model" "" v_model
      ask LLM_FALLBACK_MODELS "Fallback models, comma-separated (optional)" "" v_models_opt
    else
      LLM_BASE_URL="" LLM_FALLBACK_MODELS=""
      ask LLM_MODEL "Model" claude-sonnet-5-5 v_model
    fi
    ask LLM_API_KEY "API key" "" v_secret secret
  fi

  if [ -n "$MISSING" ]; then
    die "answers missing or invalid in $ANSWERS_IN:$MISSING"
  fi
}

show_answers() {
  local k v lines=()
  for k in $KEYS; do
    v=${!k}
    [ -n "$v" ] || continue
    case "$SECRET_KEYS" in *" $k "*) v="(set, hidden)" ;; esac
    case "$k" in IMAGES_RUN_ID|GITHUB_APP_HTML_URL) continue ;; esac
    lines+=("$(printf '%-28s %s' "$k" "$v")")
  done
  box "${lines[@]}"
}

# ---- cloud: derived values ---------------------------------------------------------------------------------------
OUTPUTS=$RIFFLE_DIR/platform-outputs.json
out() { # out <name> [key]: a Terraform output of envs/platform (lists one per line)
  if [ "$DRY" = 1 ]; then printf '<%s%s>' "$1" "${2:+.$2}"; return 0; fi
  python3 - "$OUTPUTS" "$1" "${2:-}" <<'PY'
import json, sys
v = json.load(open(sys.argv[1]))[sys.argv[2]]["value"]
if sys.argv[3]:
    v = v[sys.argv[3]]
print("\n".join(v) if isinstance(v, list) else v)
PY
}

load_outputs() {
  if [ "$DRY" = 0 ] && [ ! -s "$OUTPUTS" ]; then
    [ -d "$TF/platform/.terraform" ] || x "terraform init (platform)" terraform -chdir="$TF/platform" init -input=false -backend-config=backend.hcl
    local json
    cap json "" terraform -chdir="$TF/platform" output -json || fail "reading the platform outputs"
    (umask 077; printf '%s\n' "$json" > "$OUTPUTS")
  fi
  INGRESS_IP=$(out ingress_ip)
  PUBLIC_BASE="http://${PUBLIC_HOST:-$INGRESS_IP}"
  APP_BASE_URL=$PUBLIC_BASE/app
  WEBHOOK_URL=$PUBLIC_BASE/webhook
}

CLUSTER=""
derive() {
  CLUSTER=riffle-$ENVIRONMENT
  REPO_URL=https://github.com/$GITHUB_REPO.git
  STATE=$RIFFLE_DIR/state.cloud
}

print_manual_app_settings() {
  local base=${PUBLIC_BASE:-}
  [ -n "$base" ] || base="http://${PUBLIC_HOST:-<load balancer IP, shown after the platform step>}"
  box "Create the App at https://github.com/settings/apps/new (or your organisation's Settings > Developer settings)" \
    "" \
    "Homepage URL        $base/app" \
    "Callback URL        $base/app/auth/callback      (keep 'Expire user authorization tokens' on)" \
    "Setup URL           $base/app/setup              ('Redirect on update' on)" \
    "Webhook             active; URL and secret are set by this script (enter any URL for now)" \
    "Repository perms    Checks: read and write; Pull requests, Contents, Commit statuses, Metadata: read" \
    "Organisation perms  Members: read" \
    "Events              Pull request, Push, Check suite (installation events are always sent)" \
    "Where installable   Only on this account" \
    "" \
    "Then generate a private key (.pem) and a client secret on the App's page."
}

# ---- cloud: steps ------------------------------------------------------------------------------------------------
step_preflight() {
  need git 2.20 required
  need gcloud - required
  need gke-gcloud-auth-plugin - required "kubectl sign-in to GKE"
  need terraform 1.9 required
  need kubectl 1.28 required
  need python3 3.9 required
  need openssl - required "signs the GitHub App token"
  need gh 2.40 optional "sets repository variables and runs the images workflow for you"
  need curl - optional "the final health check"
  info "$(c dim "helm is not needed: Terraform installs Argo CD with its Helm provider.")"
  tools_verdict

  have gcloud || return 0
  local acct
  if [ "$DRY" = 1 ]; then
    show_cmd "gcloud auth list --filter=status:ACTIVE --format='value(account)'"
    show_cmd "gcloud auth application-default print-access-token"
  else
    acct=$(gcloud auth list --filter=status:ACTIVE --format='value(account)' 2>/dev/null | head -n 1)
    if [ -z "$acct" ]; then
      confirm "gcloud is not signed in. Run 'gcloud auth login' now?" || die "sign in with: gcloud auth login"
      run_fg gcloud auth login
      acct=$(gcloud auth list --filter=status:ACTIVE --format='value(account)' 2>/dev/null | head -n 1)
    fi
    okay "gcloud account: $acct"
    if ! gcloud auth application-default print-access-token >/dev/null 2>&1; then
      confirm "Terraform needs application-default credentials. Run 'gcloud auth application-default login' now?" \
        || die "run: gcloud auth application-default login"
      run_fg gcloud auth application-default login
    fi
    okay "application-default credentials (used by Terraform)"
  fi
  if have gh; then
    if gh_ready; then okay "gh signed in"
    elif [ "$DRY" = 0 ] && [ "$TTY" = 1 ] && confirm "gh is not signed in. Run 'gh auth login' now?"; then
      run_fg gh auth login
    fi
  fi
}

step_project() {
  verify_project || die "$VERR"
  okay "project $GCP_PROJECT exists, billing enabled"
}

step_apis() {
  local apis n
  apis=$(grep -Eo '"[a-z0-9.-]+\.googleapis\.com"' "$TF/platform/locals.tf" | tr -d '"' | tr '\n' ' ')
  [ -n "$apis" ] || die "no APIs found in $TF/platform/locals.tf"
  # shellcheck disable=SC2086  # one argument per API
  set -- $apis; n=$#
  # shellcheck disable=SC2086
  x "Enabling $n APIs (from envs/platform/locals.tf)" gcloud services enable $apis --project "$GCP_PROJECT"
}

step_state_bucket() {
  local bucket=gs://$STATE_BUCKET
  if [ "$DRY" = 0 ] && gcloud storage buckets describe "$bucket" --project "$GCP_PROJECT" >/dev/null 2>&1; then
    okay "$bucket exists"
  else
    x "Creating $bucket" gcloud storage buckets create "$bucket" --project "$GCP_PROJECT" --location "$GCP_REGION" \
      --uniform-bucket-level-access --public-access-prevention
  fi
  x "Turning on object versioning" gcloud storage buckets update "$bucket" --versioning
}

hcl_list() { # comma-separated -> ["a", "b"]
  local IFS=, out="" e
  for e in $1; do out="$out${out:+, }\"$e\""; done
  printf '[%s]' "$out"
}

step_config() {
  local protect=false ha_db=ZONAL ha_redis=BASIC force=true
  [ "$PROTECT" = yes ] && { protect=true; force=false; }
  [ "$HIGH_AVAILABILITY" = yes ] && { ha_db=REGIONAL; ha_redis=STANDARD_HA; }
  write_file "$TF/platform/backend.hcl" 644 <<EOF
# Written by ./setup.sh
bucket = "$STATE_BUCKET"
prefix = "riffle/$ENVIRONMENT/platform"
EOF
  write_file "$TF/platform/terraform.tfvars" 644 <<EOF
# Written by ./setup.sh from .riffle/setup.env. Nothing here is secret.
project_id        = "$GCP_PROJECT"
region            = "$GCP_REGION"
environment       = "$ENVIRONMENT"
github_repository = "$GITHUB_REPO"
state_bucket      = "$STATE_BUCKET"
alert_emails      = $(hcl_list "$ALERT_EMAILS")

cluster_deletion_protection = $protect
db_deletion_protection      = $protect
redis_deletion_protection   = $protect
storage_force_destroy       = $force
db_availability_type        = "$ha_db"
redis_tier                  = "$ha_redis"
EOF
  write_file "$TF/bootstrap/backend.hcl" 644 <<EOF
# Written by ./setup.sh
bucket = "$STATE_BUCKET"
prefix = "riffle/$ENVIRONMENT/bootstrap"
EOF
  write_file "$TF/bootstrap/terraform.tfvars" 644 <<EOF
# Written by ./setup.sh from .riffle/setup.env. Nothing here is secret.
project_id            = "$GCP_PROJECT"
region                = "$GCP_REGION"
cluster_name          = "$CLUSTER"
git_repo_url          = "$REPO_URL"
git_revision          = "$ARGO_REVISION"
state_bucket          = "$STATE_BUCKET"
platform_state_prefix = "riffle/$ENVIRONMENT/platform"
EOF
}

tf_apply() { # tf_apply <root> <minutes>
  local root=$1 mins=$2 d=$TF/$1 summary rc
  x "terraform init ($root)" terraform -chdir="$d" init -input=false -backend-config=backend.hcl
  x "terraform plan ($root)" terraform -chdir="$d" plan -input=false -out=tfplan
  if [ "$DRY" = 1 ]; then
    show_cmd "terraform -chdir=$d show -json tfplan | python3 infra/setup/tfplan_summary.py"
    confirm "Apply this plan to $GCP_PROJECT?"
    show_cmd "terraform -chdir=$d apply -input=false tfplan"
    return 0
  fi
  if summary=$(terraform -chdir="$d" show -json tfplan 2>>"$LOG" | python3 "$SETUP_DIR/tfplan_summary.py"); then rc=0; else rc=$?; fi
  if [ "$rc" = 3 ]; then rm -f "$d/tfplan"; okay "no changes"; return 0; fi
  [ "$rc" = 0 ] || { rm -f "$d/tfplan"; fail "reading the plan"; }
  local lines=("Terraform plan for envs/$root" "") line
  while IFS= read -r line; do lines+=("$line"); done <<EOF
$summary
EOF
  box "${lines[@]}"
  if ! confirm "Apply this plan to $GCP_PROJECT?"; then
    rm -f "$d/tfplan"; die "stopped before terraform apply; run ./setup.sh cloud to continue"
  fi
  x "terraform apply ($root), about $mins minutes" terraform -chdir="$d" apply -input=false tfplan
  rm -f "$d/tfplan"
}

step_platform() {
  tf_apply platform 25
  rm -f "$OUTPUTS"
  load_outputs
  okay "load balancer IP $(c bold "$INGRESS_IP")"
}

step_github_app() {
  load_outputs
  local envf=$RIFFLE_DIR/github-app.env
  if [ "$GITHUB_APP_MODE" = manifest ]; then
    if [ "$DRY" = 0 ] && [ -s "$envf" ]; then
      load_env_file "$envf"; okay "using the App created earlier: $GITHUB_APP_SLUG"
    else
      info "Your browser opens GitHub with the App's settings filled in; check them and confirm."
      info "Owner: ${GITHUB_APP_OWNER:-your personal account}. Webhook: $WEBHOOK_URL"
      local org_arg=""; [ -n "$GITHUB_APP_OWNER" ] && org_arg="--org=$GITHUB_APP_OWNER"
      run_fg python3 "$HELPER" create --base-url "$PUBLIC_BASE" --name "$GITHUB_APP_NAME" --port "$MANIFEST_PORT" \
        --out-dir "$RIFFLE_DIR" ${org_arg:+"$org_arg"} || die "creating the GitHub App failed; run ./setup.sh cloud to try again"
      if [ "$DRY" = 1 ]; then
        GITHUB_APP_ID="<app id>" GITHUB_APP_SLUG="<app slug>" GITHUB_CLIENT_ID="<client id>"
        GITHUB_APP_PRIVATE_KEY_FILE=$RIFFLE_DIR/github-app.pem
      else
        load_env_file "$envf"
      fi
      okay "GitHub App $GITHUB_APP_SLUG (id $GITHUB_APP_ID) created; credentials in .riffle/github-app.env and .pem (0600)"
    fi
  else
    print_manual_app_settings
    pause "Set the App's Homepage, Callback and Setup URLs as above, then press Enter."
  fi
  save_answers
}

put_secret() { # put_secret <secret id> <file with the value>
  local id=$1 file=$2 cur
  if [ "$DRY" = 1 ]; then
    show_cmd "gcloud secrets versions add $id --project $GCP_PROJECT --data-file=<$3>"; return 0
  fi
  mktmp cur
  if gcloud secrets versions access latest --secret "$id" --project "$GCP_PROJECT" > "$cur" 2>/dev/null && cmp -s "$cur" "$file"; then
    okay "$id already holds this value"; return 0
  fi
  x "Adding a version to $id" gcloud secrets versions add "$id" --project "$GCP_PROJECT" --data-file="$file"
}

step_secrets() {
  local ids id key f
  if [ "$DRY" = 1 ]; then
    show_cmd "terraform -chdir=$TF/platform output -json   # secrets_to_fill_by_hand"
    ids="riffle-$ENVIRONMENT-github-app-client-secret riffle-$ENVIRONMENT-github-app-private-key riffle-$ENVIRONMENT-llm-api-key"
  else
    ids=$(out secrets_to_fill_by_hand)
  fi
  for id in $ids; do
    key=${id#"riffle-$ENVIRONMENT-"}
    case "$key" in
      github-app-private-key)
        put_secret "$id" "$GITHUB_APP_PRIVATE_KEY_FILE" "the App's .pem" ;;
      github-app-client-secret)
        f=""; [ "$DRY" = 1 ] || { mktmp f; printf '%s' "$GITHUB_CLIENT_SECRET" > "$f"; }
        put_secret "$id" "$f" "client secret" ;;
      llm-api-key)
        f=""; [ "$DRY" = 1 ] || { mktmp f; printf '%s' "${LLM_API_KEY:-unused}" > "$f"; }
        put_secret "$id" "$f" "LLM key, or 'unused'" ;;
      *) die "Terraform lists a hand-filled secret this script does not know: $id. Add it with: gcloud secrets versions add $id --data-file=<file>" ;;
    esac
  done
}

step_webhook() {
  load_outputs
  local id f
  id=$(out secrets github-webhook-secret)
  if [ "$DRY" = 1 ]; then
    f="<temp file>"
    show_cmd "gcloud secrets versions access latest --secret $id --project $GCP_PROJECT > $f"
  else
    mktmp f
    gcloud secrets versions access latest --secret "$id" --project "$GCP_PROJECT" > "$f" 2>>"$LOG" || fail "reading $id"
  fi
  x "Pointing the App's webhook at $WEBHOOK_URL with Terraform's secret" \
    python3 "$HELPER" hook-config --app-id "$GITHUB_APP_ID" --key-file "$GITHUB_APP_PRIVATE_KEY_FILE" \
    --url "$WEBHOOK_URL" --secret-file "$f"
}

step_repo_vars() {
  local wip sa reg enabled
  wip=$(out github_actions workload_identity_provider)
  sa=$(out github_actions ci_images_service_account)
  reg=$(out image_registry)
  if [ "$DRY" = 0 ] && ! gh_ready; then
    box "Set these repository variables on https://github.com/$GITHUB_REPO/settings/variables/actions" "" \
      "GCP_WORKLOAD_IDENTITY_PROVIDER  $wip" "GCP_CI_IMAGES_SERVICE_ACCOUNT   $sa" "GCP_IMAGE_REGISTRY              $reg" \
      "" "Also make sure Actions are enabled on the fork: https://github.com/$GITHUB_REPO/actions"
    pause "Press Enter once they are set."
    return 0
  fi
  if cap enabled true gh api "repos/$GITHUB_REPO/actions/permissions" --jq .enabled && [ "$enabled" != true ]; then
    warn "GitHub Actions are off on $GITHUB_REPO (forks start with them off)."
    say "  Turn them on at https://github.com/$GITHUB_REPO/actions"
    pause "Press Enter once Actions are enabled."
  fi
  confirm "Set GCP_WORKLOAD_IDENTITY_PROVIDER, GCP_CI_IMAGES_SERVICE_ACCOUNT and GCP_IMAGE_REGISTRY on $GITHUB_REPO?" \
    || die "stopped; set the variables or run ./setup.sh cloud again"
  x "GCP_WORKLOAD_IDENTITY_PROVIDER" gh variable set GCP_WORKLOAD_IDENTITY_PROVIDER --repo "$GITHUB_REPO" --body "$wip"
  x "GCP_CI_IMAGES_SERVICE_ACCOUNT" gh variable set GCP_CI_IMAGES_SERVICE_ACCOUNT --repo "$GITHUB_REPO" --body "$sa"
  x "GCP_IMAGE_REGISTRY" gh variable set GCP_IMAGE_REGISTRY --repo "$GITHUB_REPO" --body "$reg"
}

tag_pinned() { # the --answers file names an image tag that is already built
  [ -n "$ANSWERS_IN" ] && grep -Eq "^IMAGE_TAG=['\"]?sha-[0-9a-f]{12}" "$ANSWERS_IN"
}

step_images() {
  local before="" run="" i status
  if tag_pinned; then okay "using IMAGE_TAG=$IMAGE_TAG from $ANSWERS_IN; no build"; return 0; fi
  if [ "$DRY" = 0 ] && ! gh_ready; then
    say "  Run the images workflow: https://github.com/$GITHUB_REPO/actions/workflows/images.yml (Run workflow, branch $ARGO_REVISION)."
    say "  Its summary gives the tag, sha-<12 characters>."
    ask IMAGE_TAG "Image tag" "" v_tag
    [ -z "$MISSING" ] || die "IMAGE_TAG is missing from $ANSWERS_IN"
    save_answers; return 0
  fi
  if [ -z "$IMAGES_RUN_ID" ]; then
    confirm "Run the images workflow on $GITHUB_REPO ($ARGO_REVISION)? It builds and pushes 10 images." \
      || die "stopped; run ./setup.sh cloud again when ready"
    local list=(gh run list --repo "$GITHUB_REPO" --workflow images.yml --event workflow_dispatch
      --branch "$ARGO_REVISION" --limit 1)
    cap before 0 "${list[@]}" --json databaseId --jq '.[0].databaseId // 0' || before=0
    x "Starting the images workflow" gh workflow run images.yml --repo "$GITHUB_REPO" --ref "$ARGO_REVISION"
    if [ "$DRY" = 1 ]; then
      run="<run id>"; IMAGE_TAG="sha-<12 characters of $ARGO_REVISION>"
      show_cmd "$(quote_cmd "${list[@]}") --json databaseId,headSha"
    else
      for i in 1 2 3 4 5 6 7 8 9 10; do
        run=$("${list[@]}" --json databaseId,headSha --jq '.[0] | "\(.databaseId) \(.headSha)"' 2>>"$LOG" || true)
        [ -n "$run" ] && [ "${run%% *}" != "$before" ] && break
        run=""; sleep 3
      done
      [ -n "$run" ] || fail "finding the images workflow run"
      IMAGES_RUN_ID=${run%% *}
      IMAGE_TAG=sha-$(printf '%s' "${run#* }" | cut -c1-12)
      save_answers
      okay "run $IMAGES_RUN_ID builds tag $IMAGE_TAG: https://github.com/$GITHUB_REPO/actions/runs/$IMAGES_RUN_ID"
    fi
  fi
  cap status "in_progress" gh run view "${IMAGES_RUN_ID:-<run id>}" --repo "$GITHUB_REPO" --json status,conclusion \
    --jq '.status + " " + (.conclusion // "")' || fail "reading the images run"
  case "$status" in
    "completed success") ;;
    completed*)
      local failed_run=$IMAGES_RUN_ID; IMAGES_RUN_ID="" IMAGE_TAG=""; save_answers
      die "the images workflow failed (https://github.com/$GITHUB_REPO/actions/runs/$failed_run); fix it, then run ./setup.sh cloud to start a new build" ;;
    *)
      local wait=yes
      if [ "$DRY" = 0 ] && [ "$YES" = 0 ] && [ "$TTY" = 1 ]; then
        confirm "Wait here for the build (about 20 minutes)?" || wait=no
      fi
      if [ "$wait" = no ]; then
        say "  Run ./setup.sh cloud again once it finishes; setup resumes here."; exit 0
      fi
      x "Building images (about 20 minutes)" gh run watch "${IMAGES_RUN_ID:-<run id>}" --repo "$GITHUB_REPO" --exit-status --interval 30
      ;;
  esac
  IMAGES_RUN_ID=""; save_answers
  okay "images pushed with tag $IMAGE_TAG"
}

step_manifests() {
  local llm=false
  [ "$LLM_ENABLED" = yes ] && llm=true
  load_outputs
  write_file infra/config.env 644 <<EOF
# Written by ./setup.sh. Values match envs/platform's terraform.tfvars. Nothing here is secret.
REPO_URL=$REPO_URL
GCP_PROJECT=$GCP_PROJECT
GCP_REGION=$GCP_REGION
ENVIRONMENT=$ENVIRONMENT
IMAGE_REGISTRY=$(out image_registry)
IMAGE_TAG=$IMAGE_TAG
GITHUB_APP_ID=$GITHUB_APP_ID
GITHUB_APP_SLUG=$GITHUB_APP_SLUG
GITHUB_CLIENT_ID=$GITHUB_CLIENT_ID
APP_BASE_URL=$APP_BASE_URL
LLM_ENABLED=$llm
LLM_PROVIDER=${LLM_PROVIDER:-anthropic}
LLM_MODEL=${LLM_MODEL:-claude-sonnet-5-5}
LLM_BASE_URL=$LLM_BASE_URL
LLM_FALLBACK_MODELS=$LLM_FALLBACK_MODELS
EOF
  x "Filling infra/k8s from infra/config.env" infra/configure.sh
}

find_remote() { # the git remote that points at GITHUB_REPO
  local r u
  for r in $(git remote); do
    u=$(git remote get-url "$r" 2>/dev/null || true)
    case "$u" in *"github.com"[:/]"$GITHUB_REPO" | *"github.com"[:/]"$GITHUB_REPO".git | *"github.com"[:/]"$GITHUB_REPO"/) echo "$r"; return 0 ;; esac
  done
  return 1
}

step_push() {
  local remote="" branch changes vis
  if ! remote=$(find_remote); then
    [ "$DRY" = 1 ] && { remote=origin; warn "(dry run) no remote points at $GITHUB_REPO; showing origin"; }
  fi
  [ -n "$remote" ] || die "no git remote points at github.com/$GITHUB_REPO; add one: git remote add fork https://github.com/$GITHUB_REPO.git"
  branch=$(git rev-parse --abbrev-ref HEAD)
  changes=$(git status --porcelain -- infra/k8s)
  if [ -n "$changes" ] || [ "$DRY" = 1 ]; then
    [ "$DRY" = 1 ] || say "  $(git diff --stat -- infra/k8s | tail -n 1)"
    [ "$branch" = "$ARGO_REVISION" ] || warn "you are on branch $branch; it will be pushed to $ARGO_REVISION on $remote"
    confirm "Commit infra/k8s and push it to $remote ($GITHUB_REPO) branch $ARGO_REVISION? Argo CD deploys from there." \
      || die "stopped; commit and push infra/k8s yourself, then run ./setup.sh cloud --from credentials"
    x "Committing infra/k8s" git commit -m "infra: configure Riffle for $GCP_PROJECT ($ENVIRONMENT)" -- infra/k8s
  fi
  x "Pushing to $remote $ARGO_REVISION" git push "$remote" "HEAD:refs/heads/$ARGO_REVISION"
  if gh_ready && cap vis PUBLIC gh repo view "$GITHUB_REPO" --json visibility --jq .visibility && [ "$vis" != PUBLIC ]; then
    warn "$GITHUB_REPO is $vis: Argo CD needs read access. After the Argo CD step, add a token as a repository secret:"
    say "    kubectl -n argocd create secret generic riffle-repo --from-literal=type=git \\"
    say "      --from-literal=url=$REPO_URL --from-literal=username=git --from-literal=password=<read-only token>"
    say "    kubectl -n argocd label secret riffle-repo argocd.argoproj.io/secret-type=repository"
  fi
}

step_credentials() {
  x "Fetching credentials for $CLUSTER" gcloud container clusters get-credentials "$CLUSTER" \
    --region "$GCP_REGION" --project "$GCP_PROJECT" --dns-endpoint
}

step_argocd() { tf_apply bootstrap 10; }

VERIFY_MINUTES=${RIFFLE_VERIFY_MINUTES:-20}
step_verify() {
  load_outputs
  local jp='{range .items[*]}{.metadata.name}{" "}{.status.sync.status}{" "}{.status.health.status}{"\n"}{end}'
  if [ "$DRY" = 1 ]; then
    show_cmd "kubectl -n argocd get applications.argoproj.io -o jsonpath='$jp'   # until every one is Synced and Healthy"
    show_cmd "kubectl get pods -A --no-headers"
    show_cmd "curl -fsS -m 5 $PUBLIC_BASE/healthz"
    return 0
  fi
  local deadline=$((SECONDS + VERIFY_MINUTES * 60)) apps total good
  while :; do
    apps=$(kubectl -n argocd get applications.argoproj.io -o jsonpath="$jp" 2>>"$LOG" || true)
    total=$(printf '%s\n' "$apps" | grep -c . || true)
    good=$(printf '%s\n' "$apps" | grep -c ' Synced Healthy$' || true)
    [ "$total" -gt 0 ] && [ "$good" = "$total" ] && break
    [ "$SECONDS" -ge "$deadline" ] && break
    if [ "$TTY" = 1 ]; then printf '\r  %s %s/%s applications synced and healthy ' "$(c accent "$S_RUN")" "$good" "$total" >&2
    else printf '  %s/%s applications synced and healthy\n' "$good" "$total"; fi
    sleep 20
  done
  [ "$TTY" = 1 ] && printf '\r\033[K' >&2
  printf '%s\n' "$apps" | awk 'NF { printf "    %-24s %-10s %s\n", $1, $2, $3 }'
  if [ "$total" -gt 0 ] && [ "$good" = "$total" ]; then okay "all $total applications synced and healthy"
  else warn "$good of $total applications are healthy after $VERIFY_MINUTES minutes; Argo CD keeps syncing. Check again: ./setup.sh cloud --from verify"; fi
  local bad
  bad=$(kubectl get pods -A --no-headers 2>>"$LOG" | awk '{ split($3, r, "/"); if (($4 != "Running" && $4 != "Completed") || ($4 == "Running" && r[1] != r[2])) print "    " $1 "/" $2 " " $4 }' || true)
  if [ -n "$bad" ]; then warn "pods not ready yet:"; printf '%s\n' "$bad" | head -n 15; else okay "every pod is ready"; fi
  if have curl && curl -fsS -m 5 "$PUBLIC_BASE/healthz" >/dev/null 2>&1; then okay "intake answers on $PUBLIC_BASE/healthz"
  else warn "$PUBLIC_BASE/healthz does not answer yet (the load balancer takes up to 10 minutes after the Gateway syncs)"; fi
}

summary_cloud() {
  local settings="https://github.com/settings/apps/$GITHUB_APP_SLUG"
  [ -n "$GITHUB_APP_OWNER" ] && settings="https://github.com/organizations/$GITHUB_APP_OWNER/settings/apps/$GITHUB_APP_SLUG"
  section "Done"
  box "$(c bold 'Riffle is deployed') to $GCP_PROJECT ($ENVIRONMENT, $GCP_REGION)" "" \
    "Dashboard       $APP_BASE_URL" \
    "Webhook         $WEBHOOK_URL" \
    "Install the App https://github.com/apps/$GITHUB_APP_SLUG/installations/new" \
    "App settings    $settings" \
    "Argo CD UI      kubectl -n argocd port-forward svc/argocd-server 8080:443" \
    "Grafana         kubectl -n observability port-forward svc/grafana 3000:80" \
    "" \
    "Created: GKE Autopilot $CLUSTER, Cloud SQL, Memorystore, Pub/Sub, buckets, KMS," \
    "Secret Manager, Artifact Registry, Cloud Armor, Argo CD; state in gs://$STATE_BUCKET"
  section "Next steps"
  say "  1. Install the App on the repositories to rank: https://github.com/apps/$GITHUB_APP_SLUG/installations/new"
  say "  2. Register a first model; until then every PR is shown unranked (README.md, 'Model training')."
  say "  3. Sign in to the dashboard at $APP_BASE_URL and pick per-repository settings."
  if [ -n "$PUBLIC_HOST" ]; then
    say "  4. Point DNS for $PUBLIC_HOST at $INGRESS_IP (an A record) if you have not yet."
  fi
  say ""
  say "  Rerun or resume:  ./setup.sh cloud            Redeploy a new build: ./setup.sh cloud --from images"
  say "  Teardown:         ./setup.sh destroy          Answers and logs:     .riffle/ (holds secrets)"
}

mode_cloud() {
  STEPS=$CLOUD_STEPS
  STATE=$RIFFLE_DIR/state.cloud
  check_from
  section "Plan"; show_plan
  [ "$DRY" = 1 ] && info "$(c warn 'Dry run: commands are printed, nothing is changed.')"
  run_step preflight
  [ -n "$FROM" ] && [ "$FROM" != preflight ] && PAST_FROM=0
  if [ "$NONINT" = 0 ] && [ -s "$ANSWERS_FILE" ]; then
    show_answers
    if confirm "Reuse these saved answers?"; then REUSE=1; fi
  fi
  questions_cloud
  derive
  if [ "$NONINT" = 1 ]; then section "Your answers (from $ANSWERS_IN)"; else section "Your answers"; fi
  show_answers
  [ "$NONINT" = 1 ] || [ "$REUSE" = 1 ] || confirm "Continue with these answers?" || die "stopped; nothing was changed"
  if [ "$DRY" = 0 ]; then
    save_answers
    warn ".riffle/setup.env holds secrets (mode 0600, gitignored). Keep it private; delete it when you no longer need to rerun."
  fi
  local s
  for s in $CLOUD_STEPS; do [ "$s" = preflight ] || run_step "$s"; done
  summary_cloud
}

# ---- local -------------------------------------------------------------------------------------------------------
COMPOSE_OVERRIDE=""
step_local_tools() {
  need git 2.20 required
  need make 3.81 required
  need python3 3.9 required
  need openssl - required
  need go 1.21 required "intake; newer toolchains are fetched by go itself"
  need bun 1.3 required "the dashboard's dependencies"
  if have docker && docker compose version >/dev/null 2>&1; then
    need docker 2.0 required
  elif have podman && podman compose version >/dev/null 2>&1; then
    okay "podman compose"; COMPOSE_OVERRIDE="podman compose -f infra/docker/local/compose.yaml --env-file .env"
  else
    printf '  %s %-24s %s\n' "$(c err "$S_FAIL")" "docker compose" "missing. Install: $(hint docker)" >&2; TOOLS_BAD=1
  fi
  need uv - optional "fetches Python 3.12 for the virtualenvs"
  if ! have uv && ! have python3.12; then
    warn "neither uv nor python3.12 found: make bootstrap uses python3, CI uses 3.12. Install uv: $(hint uv)"
  fi
  tools_verdict
}

step_local_env() {
  if [ -f .env ]; then okay ".env exists; kept as is"; return 0; fi
  if [ "$DRY" = 1 ]; then show_cmd "cp .env.example .env   # with a random SESSION_KEY and WEBHOOK_SECRET"; return 0; fi
  local key hook
  key=$(openssl rand -hex 32); hook=$(openssl rand -hex 20)
  (umask 077; awk -v k="$key" -v h="$hook" '
    /^SESSION_KEY=/ { print "SESSION_KEY=" k; next }
    /^WEBHOOK_SECRET=/ { print "WEBHOOK_SECRET=" h; next }
    { print }' .env.example > .env)
  okay "wrote .env from .env.example (random SESSION_KEY and WEBHOOK_SECRET)"
}

make_x() { # make_x <title> <target>
  if [ -n "$COMPOSE_OVERRIDE" ]; then x "$1" make "$2" "COMPOSE=$COMPOSE_OVERRIDE"; else x "$1" make "$2"; fi
}
step_local_bootstrap() { make_x "make bootstrap: virtualenvs, bun install, go mod download (several minutes)" bootstrap; }
step_local_up() { make_x "make up: Postgres, Redis, Pub/Sub emulator, intake, scorer" up; }
step_local_seed() { make_x "make seed: the fixture tenant" seed; }

mode_local() {
  STEPS=$LOCAL_STEPS
  STATE=$RIFFLE_DIR/state.local
  check_from
  [ "$DRY" = 0 ] && mkdir -p "$RIFFLE_DIR" && chmod 700 "$RIFFLE_DIR"
  section "Plan"; show_plan
  [ "$DRY" = 1 ] && info "$(c warn 'Dry run: commands are printed, nothing is changed.')"
  run_step local-tools
  [ -n "$FROM" ] && [ "$FROM" != local-tools ] && PAST_FROM=0
  [ "$NONINT" = 1 ] || confirm "Install the dependencies and start the local stack with Docker (a few GB the first time)?" \
    || die "stopped; nothing was changed"
  local s
  for s in $LOCAL_STEPS; do [ "$s" = local-tools ] || run_step "$s"; done
  section "Done"
  box "$(c bold 'The local stack is running')" "" \
    "Webhooks (intake)  http://localhost:8081/webhook   (secret: WEBHOOK_SECRET in .env)" \
    "Postgres           localhost:5432, database riffle" \
    "Pub/Sub emulator   localhost:8085" \
    "" \
    "make replay        send a fixture PR through the scorer" \
    "make ps / logs     what is running / follow the logs" \
    "make down          stop it (make reset also deletes the data)" \
    "" \
    "No model is registered locally, so PRs are stored unranked. 'make up MLFLOW=1' adds a registry."
}

# ---- status ------------------------------------------------------------------------------------------------------
table() { # table <col,col,...> ; rows on stdin, comma-separated
  local rows; rows=$(cat)
  [ -n "$rows" ] || return 0
  if [ "$GUM_UI" = 1 ]; then
    printf '%s\n' "$rows" | gum table --print --border rounded --border.foreground 212 -s , -c "$1"
  else
    { printf '%s\n' "$1"; printf '%s\n' "$rows"; } | awk -F, '{ printf "    "; for (i = 1; i <= NF; i++) printf "%-26s", $i; print "" }'
  fi
}

mode_status() {
  local apps ctx
  if [ -s "$ANSWERS_FILE" ]; then load_env_file "$ANSWERS_FILE"; fi
  section "Cloud steps"
  STEPS=$CLOUD_STEPS STATE=$RIFFLE_DIR/state.cloud
  show_plan
  if [ -s "$ANSWERS_FILE" ]; then
    section "Saved answers (.riffle/setup.env)"; show_answers
  else
    info "no saved answers yet: run ./setup.sh cloud"
  fi
  if [ -s "$OUTPUTS" ] && [ -n "$ENVIRONMENT" ]; then
    INGRESS_IP=$(out ingress_ip)
    section "Addresses"
    say "  Dashboard  http://${PUBLIC_HOST:-$INGRESS_IP}/app"
    say "  Webhook    http://${PUBLIC_HOST:-$INGRESS_IP}/webhook"
    [ -z "$GITHUB_APP_SLUG" ] || say "  App        https://github.com/apps/$GITHUB_APP_SLUG"
  fi
  if [ -n "$ENVIRONMENT" ] && have kubectl; then
    ctx=$(kubectl config current-context 2>/dev/null || true)
    if [[ $ctx == *"riffle-$ENVIRONMENT" ]]; then
      section "Argo CD applications ($ctx)"
      apps=$(kubectl --request-timeout=10s -n argocd get applications.argoproj.io \
        -o jsonpath='{range .items[*]}{.metadata.name}{","}{.status.sync.status}{","}{.status.health.status}{"\n"}{end}' 2>/dev/null || true)
      if [ -n "$apps" ]; then printf '%s\n' "$apps" | table "Application,Sync,Health"
      else warn "the cluster did not answer (refresh credentials: ./setup.sh cloud --from credentials)"; fi
    else
      info "kubectl is not pointed at riffle-$ENVIRONMENT; the cluster is not queried"
    fi
  fi
  section "Local steps"
  STEPS=$LOCAL_STEPS STATE=$RIFFLE_DIR/state.local
  show_plan
  if [ -f .env ]; then info ".env exists; 'make ps' shows the local stack"; fi
}

# ---- destroy -----------------------------------------------------------------------------------------------------
mode_destroy() {
  [ -s "$ANSWERS_FILE" ] && load_env_file "$ANSWERS_FILE"
  [ -n "$ANSWERS_IN" ] && load_env_file "$ANSWERS_IN"
  local env=${ENVIRONMENT:-<environment>} project=${GCP_PROJECT:-<project>} region=${GCP_REGION:-<region>}
  section "Teardown (nothing is run)"
  say "Deleting the cluster's load balancer first matters: GKE made it from the Gateway, not Terraform, and it holds"
  say "the reserved IP and the network. Turn deletion protection off first if you chose it (PROTECT=yes)."
  say ""
  say "  # 1. Stop Argo CD from recreating things, then delete the Gateway so GKE removes the load balancer"
  say "  gcloud container clusters get-credentials riffle-$env --region $region --project $project --dns-endpoint"
  say "  kubectl -n argocd patch application riffle-root --type merge -p '{\"spec\":{\"syncPolicy\":null}}'"
  say "  kubectl -n argocd delete applications.argoproj.io --all --cascade=orphan"
  say "  kubectl -n riffle-gateway delete gateway riffle --wait   # wait until the load balancer is gone"
  say ""
  say "  # 2. Argo CD and the in-cluster settings, then the platform"
  say "  terraform -chdir=$TF/bootstrap destroy"
  say "  # PROTECT=yes: set the *_deletion_protection values to false and storage_force_destroy to true in"
  say "  # $TF/platform/terraform.tfvars, terraform apply, then:"
  say "  terraform -chdir=$TF/platform destroy"
  say ""
  say "  # 3. Optional: the state bucket, the GitHub App and the local answers"
  say "  gcloud storage rm -r gs://${STATE_BUCKET:-<state bucket>}"
  say "  # delete the App in its settings on GitHub; then: rm -rf .riffle"
}

# ---- main --------------------------------------------------------------------------------------------------------
main() {
  banner
  if [ -z "$MODE" ]; then
    if [ "$NONINT" = 1 ] || [ "$TTY" = 0 ]; then die "say which mode: ./setup.sh cloud or ./setup.sh local"; fi
    local m=""
    choose m "Where should Riffle run?" cloud cloud local
    MODE=$m
  fi
  case "$MODE" in status) mode_status; return ;; destroy) mode_destroy; return ;; esac
  [ "$TTY" = 1 ] || [ "$NONINT" = 1 ] || [ "$DRY" = 1 ] \
    || die "no terminal: pass --answers FILE (and --yes) to run unattended"
  if [ -s "$ANSWERS_FILE" ]; then load_env_file "$ANSWERS_FILE"; fi
  if [ -n "$ANSWERS_IN" ]; then load_env_file "$ANSWERS_IN"; fi
  if [ "$DRY" = 0 ]; then mkdir -p "$RIFFLE_DIR"; chmod 700 "$RIFFLE_DIR"; fi
  case "$MODE" in
    cloud) mode_cloud ;;
    local) mode_local ;;
  esac
}

main
