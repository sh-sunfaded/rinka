#!/usr/bin/env bash
# Run the consolidated Go host, extension, distribution, and style checks.
# Real Firefox, the user's HOME, and external network are not used.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

go test ./native-host/src
unformatted="$(gofmt -l native-host/src)"
if [[ -n "$unformatted" ]]; then
  echo "rinka: gofmtが必要なfileがあります" >&2
  exit 1
fi
bash tools/build-host.sh
node --experimental-strip-types --no-warnings test/run-tests.ts
bash tools/ts-style-check.sh
