#!/usr/bin/env bash
# rinkaのlocal testを一括実行する。実HOME・Firefox・networkには触らない。
# 実Nix buildだけはRINKA_NIX_BUILD=1を明示した時だけ動き、未指定なら1件skip。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

(cd native-host && go test ./...)
node --experimental-strip-types --no-warnings test/run-tests.ts
node --experimental-strip-types --no-warnings test/feature-tests.ts
node --experimental-strip-types --no-warnings test/distribution-tests.ts
bash tools/ts-style-check.sh
