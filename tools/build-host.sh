#!/usr/bin/env bash
# Build the single runtime native-host binary without VCS metadata.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

command -v go >/dev/null 2>&1 || { echo "rinka: Go 1.23以降が必要です" >&2; exit 1; }
if [[ -L native-host/bin || -L native-host/bin/rinka-host ]]; then
  echo "rinka: binary出力pathのsymlinkは拒否します" >&2
  exit 1
fi
if [[ -e native-host/bin && ! -d native-host/bin ]]; then
  echo "rinka: native-host/bin はdirectoryである必要があります" >&2
  exit 1
fi
mkdir -p native-host/bin
umask 022
(
  cd native-host
  CGO_ENABLED=0 go build -buildvcs=false -trimpath -ldflags '-s -w -buildid=' \
    -o bin/rinka-host ./cmd/rinka-host
)
chmod 0755 native-host/bin/rinka-host
