#!/usr/bin/env bash
# Riffle setup: from a fresh clone of your fork to a running installation, in one command.
#
#   ./setup.sh                 the welcome screen: cloud, local, status or teardown
#   ./setup.sh cloud           deploy to your Google Cloud project and GitHub App
#   ./setup.sh local           the local stack with Docker
#   ./setup.sh --help          every mode and flag
#
# The wizard is a Go program, tools/setup (cmd/riffle-setup). This shim runs it with `go run` (Go 1.22 or later;
# a newer toolchain is fetched by Go itself when needed). Without Go it says how to install it. The previous bash
# version is infra/setup/setup-legacy.sh, same modes and flags.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")" && pwd)

go_ok() {
  command -v go >/dev/null 2>&1 || return 1
  local v; v=$(go env GOVERSION 2>/dev/null) || return 1
  v=${v#go}
  local major=${v%%.*} rest=${v#*.}
  local minor=${rest%%[!0-9]*}
  [ "${major:-0}" -gt 1 ] || { [ "${major:-0}" -eq 1 ] && [ "${minor:-0}" -ge 22 ]; }
}

if go_ok; then
  cd "$ROOT/tools/setup"
  # Build once into .riffle/bin, rebuilt when the sources change; go's own cache makes this quick.
  bin=$ROOT/.riffle/bin/riffle-setup
  mkdir -p "$ROOT/.riffle/bin" && chmod 700 "$ROOT/.riffle"
  go build -o "$bin" ./cmd/riffle-setup
  cd "$ROOT"
  exec "$bin" "$@"
fi

cat >&2 <<'MSG'
riffle-setup needs Go 1.22 or later (the setup wizard is a Go program in tools/setup).
  macOS:  brew install go
  Linux:  https://go.dev/doc/install (or your package manager: apt install golang / dnf install golang)
Then run ./setup.sh again. To use the previous bash wizard instead: infra/setup/setup-legacy.sh --help
MSG
exit 1
