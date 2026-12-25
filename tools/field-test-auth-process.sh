#!/usr/bin/env bash
# rinkaの無効Bearer拒否と、OFF前後のhost processを観察する確認script。
# 使い方: FirefoxでrinkaをON/Wにしてから `bash tools/field-test-auth-process.sh`。
# 本物のtokenとtoken fileは読まない。
# Optionsのtoggleは変更しない。processへの終了signalも送らない。
# kill -0だけを使い、processの存在を確認する。

set -uo pipefail

URL='http://127.0.0.1:8765/mcp'
DUMMY_AUTH='Authorization: Bearer invalid'

probe() {
  local id="$1"
  local timeout="$2"
  local payload

  [[ "$id" =~ ^[0-9]+$ ]] || return 64
  printf -v payload '{"jsonrpc":"2.0","id":%s,"method":"ping"}' "$id"
  curl -sS -o /dev/null -w '%{http_code}' --max-time "$timeout" \
    -X POST "$URL" \
    -H "$DUMMY_AUTH" \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    --data "$payload"
}

for cmd in curl ps awk; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    printf '必要なcommandがありません: %s\n' "$cmd"
    exit 1
  fi
done

CODE="$(probe 901 5)"
printf '無効Bearer: HTTP %s（401想定）\n' "$CODE"
if [[ "$CODE" != '401' ]]; then
  printf '401以外なので中止します。hostのURLと起動状態を確認してください。\n'
  exit 1
fi

mapfile -t PIDS < <(
  ps -eo pid=,args= | awk '$1 ~ /^[0-9]+$/ && ($0 ~ /[r]inka-host/ || $0 ~ /[r]inka\/.*native-host\/.*src\/index\.ts/) {print $1}'
)
if (( ${#PIDS[@]} == 0 )); then
  printf 'rinka hostのPIDを特定できません。ONのまま中止します。\n'
  ps -eo pid=,ppid=,args= | grep -E '[r]inka|[n]ative-host' || true
  exit 1
fi

PS_LIST="${PIDS[*]}"
printf 'ON中のPID: %s\n' "$PS_LIST"
ps -o pid=,ppid=,stat=,args= -p "$PS_LIST"

if ! read -r -p 'FirefoxのrinkaをOFFにしてからEnter: ' reply; then
  printf '入力がありません。Firefox側はOFFに戻してください。\n'
  exit 1
fi
sleep 2

ALIVE=0
for pid in "${PIDS[@]}"; do
  if kill -0 "$pid" 2>/dev/null; then
    printf 'PID %s: still alive\n' "$pid"
    ALIVE=1
  else
    printf 'PID %s: gone\n' "$pid"
  fi
done

OFF_CODE="$(probe 902 3 2>/dev/null)"
printf 'OFF ping HTTP %s（000想定）\n' "$OFF_CODE"

if (( ALIVE == 0 )) && [[ "$OFF_CODE" == '000' ]]; then
  printf 'PASS: 無効Bearerは401、OFF後にPID消失と接続拒否を確認しました。\n'
  exit 0
fi

printf 'FAIL: PID消失またはOFF後の接続拒否を確認できませんでした。\n'
exit 1
