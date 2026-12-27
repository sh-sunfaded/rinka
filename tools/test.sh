#!/usr/bin/env bash
# 保持したNode testとTS styleを1回実行する。Go hostと配布suiteはCIの専用jobで実行する。
# 実HOME・Firefox・networkには触らない。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

node --experimental-strip-types --no-warnings test/run-tests.ts
bash tools/ts-style-check.sh
