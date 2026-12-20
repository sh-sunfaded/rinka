#!/usr/bin/env bash
# rinka native host launcher（Firefoxからspawnされる）
#
# 使い方:
#   rinka-host.sh              … host起動（Firefoxが使う。stdin/stdoutはNative Messaging素）
#   rinka-host.sh token        … ~/.config/rinka/token に0600で32字トークンを生成
#   rinka-host.sh macro add/list/show/delete … 名前付きmacroを~/.config/rinka/macros.json（0600）で管理
#                                showは既定でfill/header値をmask。localの--revealだけが原文を表示
#   rinka-host.sh check [URL]  … 接続点検。正トークン+許可Origin（chat.mistral.ai）で
#                                pingを撃ち、応答から原因を1秒で断定する（要 curl）:
#                                200/202=hostは正常（Vibe Work側の登録を見直す）
#                                401=トークン不一致 / 403=Origin/funnel経路
#                                404=URLが/mcpに届かない / 接続不能=host/funnel落ち
#                                URL省略時は http://$RINKA_HOST:$RINKA_PORT/mcp
#                                （funnel経由は https://<tailnet>.ts.net/mcp を渡す）
#   rinka-host.sh diagnose [FUNNEL_URL] … 5層復旧診断（v0.4.6・2026-12-10の接続劣化を受けた恒久改修）:
#                                L1 host到達(ローカル) → L2 Bearerトークン → L3 MCP handshake＋tools/list
#                                → L4 funnel/証明書（FUNNEL_URL指定時）→ L5 Vibe Work側登録（目視チェックリスト）
#                                早い層でFAILしたらそこで止まる（そこが原因）。
#
# Node 22（--experimental-strip-types）必須。tsx等の依存ゼロ。
# RINKA_NODEには絶対pathの実行fileを指定できる。launcherだけで消費し、hostへは渡さない。

set -euo pipefail

# stable commandからのsymlinkを解決し、install済みtreeのsrcを見つける（A2）。
SOURCE="${BASH_SOURCE[0]}"
SYMLINK_DEPTH=0
while [[ -L "$SOURCE" ]]; do
  SYMLINK_DEPTH=$((SYMLINK_DEPTH + 1))
  if (( SYMLINK_DEPTH > 40 )); then
    echo "rinka: symlinkの解決が40回を超えました: ${BASH_SOURCE[0]}" >&2
    exit 1
  fi
  SOURCE_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
  LINK_TARGET="$(readlink "$SOURCE")"
  if [[ "$LINK_TARGET" == /* ]]; then
    SOURCE="$LINK_TARGET"
  else
    SOURCE="$SOURCE_DIR/$LINK_TARGET"
  fi
done
HERE="$(cd -P "$(dirname "$SOURCE")" && pwd)"
unset SOURCE SOURCE_DIR LINK_TARGET SYMLINK_DEPTH
export RINKA_TOKEN_PATH="${RINKA_TOKEN_PATH:-$HOME/.config/rinka/token}"

resolve_node() {
  local candidate=""
  if [[ -n "${RINKA_NODE:-}" ]]; then
    candidate="$RINKA_NODE"
    if [[ "$candidate" != /* ]]; then
      echo "rinka: RINKA_NODE は絶対pathで指定してください（実測: $candidate）" >&2
      return 1
    fi
  else
    candidate="$(command -v node 2>/dev/null || true)"
    if [[ -z "$candidate" ]]; then
      echo "rinka: node が見つかりません。RINKA_NODE にNode 22の絶対pathを指定してください" >&2
      return 1
    fi
    if [[ "$candidate" != /* ]]; then
      echo "rinka: PATH のnodeが絶対pathで解決できません（実測: $candidate）" >&2
      return 1
    fi
  fi
  if [[ ! -f "$candidate" || ! -x "$candidate" ]]; then
    echo "rinka: RINKA_NODE は実行可能なfileを指定してください（実測: $candidate）" >&2
    return 1
  fi
  NODE_BIN="$candidate"
  # hostの未知RINKA_*拒否を緩めず、launcher専用varを子processへ漏らさない。
  unset RINKA_NODE
}

if [[ "${1:-}" == "token" ]]; then
  mkdir -p "$(dirname "$RINKA_TOKEN_PATH")"
  head -c 32 /dev/urandom | base64 > "$RINKA_TOKEN_PATH"
  chmod 600 "$RINKA_TOKEN_PATH"
  echo "rinka: トークンを $RINKA_TOKEN_PATH に生成しました（0600）"
  exit 0
fi

if [[ "${1:-}" == "macro" ]]; then
  shift
  resolve_node
  exec "$NODE_BIN" --experimental-strip-types --no-warnings "$HERE/../src/macros.ts" "$@"
fi

if [[ "${1:-}" == "check" ]]; then
  # host/portは config.ts と同じ既定（127.0.0.1 / 8765）。::1 はURL組み立てのためだけ括る。
  rhost="${RINKA_HOST:-127.0.0.1}"
  if [[ "$rhost" == *:* ]]; then rhost="[$rhost]"; fi
  rurl="${2:-http://${rhost}:${RINKA_PORT:-8765}/mcp}"

  # トークン: env RINKA_TOKEN > RINKA_TOKEN_PATH のファイル（config.ts の loadToken と同じ順）
  if [[ -n "${RINKA_TOKEN:-}" ]]; then
    rtok="$RINKA_TOKEN"
    rsrc="環境変数 RINKA_TOKEN"
  else
    if [[ ! -f "$RINKA_TOKEN_PATH" ]]; then
      echo "rinka: check → トークンファイルがありません（$RINKA_TOKEN_PATH）。rinka-host.sh token で生成してください"
      exit 1
    fi
    rtok="$(tr -d ' \t\r\n' < "$RINKA_TOKEN_PATH")"
    rsrc="$RINKA_TOKEN_PATH"
  fi

  # 正トークン+許可Originで ping を撃つ。応答コードだけで切る（本文は読まない）。
  curl_rc=0
  rstatus="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 \
    -X POST \
    -H "Authorization: Bearer ${rtok}" \
    -H 'Origin: https://chat.mistral.ai' \
    -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"ping"}' \
    "$rurl" 2>/dev/null)" || curl_rc=$?

  if [[ "$curl_rc" -eq 127 ]]; then
    echo "rinka: check → curl が見つかりません。インストールしてください"
    exit 1
  fi
  if [[ "$curl_rc" -ne 0 ]]; then
    echo "rinka: check → $rurl へ接続できません（curl終了コード ${curl_rc}）＝ host/funnel落ち"
    echo "  トグルがOFFならONに。funnel経由なら tailscale funnel 8765 の状態を確認"
    exit 1
  fi
  case "$rstatus" in
    200|202)
      echo "rinka: check → ${rstatus}（正常）。host・トークン・Originは通っています"
      echo "  繋がらないならVibe Work側の登録（URL・Bearer）を見直してください"
      ;;
    401)
      echo "rinka: check → 401。hostは稼働中ですがトークンが違います（${rsrc} とhost側の鍵の食い違い。token再生成後にhostをspawnし直していない等）"
      exit 1
      ;;
    403)
      echo "rinka: check → 403。Origin/funnel経路の問題です（funnel URLの誤り・リスナーが現行hostでない疑い）"
      exit 1
      ;;
    404)
      echo "rinka: check → 404。URLが POST /mcp に届いていません（URL末尾の /mcp を確認）"
      exit 1
      ;;
    *)
      echo "rinka: check → 想定外の応答 ${rstatus}。~/.config/rinka/audit.jsonl を確認してください"
      exit 1
      ;;
  esac
  exit 0
fi

if [[ "${1:-}" == "diagnose" ]]; then
  # 5層復旧診断（v0.4.6）。層の定義は「繋がらない」を上から順に潰す順序:
  #   L1 hostプロセスが生きてHTTPを返すか（ローカル）
  #   L2 Bearerトークンがhost側と一致するか
  #   L3 MCP handshake（initialize）とツールカタログ（tools/list）が通るか
  #   L4 funnel経由（ts.net）で到達できるか＋証明書の残日数
  #   L5 Vibe Work側の登録・セッション（目視チェックリスト。server側0 toolsの既知事例=2026-12-10実害）
  rhost="${RINKA_HOST:-127.0.0.1}"
  if [[ "$rhost" == *:* ]]; then rhost="[$rhost]"; fi
  local_url="http://${rhost}:${RINKA_PORT:-8765}/mcp"
  funnel_url="${2:-}"

  # トークン解決（checkと同じ順: env RINKA_TOKEN > RINKA_TOKEN_PATH ファイル）
  rtok=""
  rsrc=""
  if [[ -n "${RINKA_TOKEN:-}" ]]; then
    rtok="$RINKA_TOKEN"
    rsrc="環境変数 RINKA_TOKEN"
  elif [[ -f "$RINKA_TOKEN_PATH" ]]; then
    rtok="$(tr -d ' \t\r\n' < "$RINKA_TOKEN_PATH")"
    rsrc="$RINKA_TOKEN_PATH"
  fi
  authhdr=()
  if [[ -n "$rtok" ]]; then authhdr=(-H "Authorization: Bearer $rtok"); fi

  echo "== rinka diagnose =="

  # L1: host到達（ローカル）。わざと誤トークンでよい: HTTP応答があればhostは生きている
  s1="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Authorization: Bearer diagnose-dummy' -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"ping"}' "$local_url" 2>/dev/null)" || s1="CONNFAIL"
  if [[ "$s1" == "CONNFAIL" || "$s1" == "000" ]]; then
    echo "L1 host到達: FAIL ($local_url に接続できません) = hostプロセスがいない"
    echo "  → FirefoxのrinkaトグルがONか確認（OFFならクリックでON。spawnされていない）"
    exit 1
  fi
  echo "L1 host到達: OK (HTTP $s1。401でもhost自体は生きている)"

  # L2: トークン一致
  if [[ -z "$rtok" ]]; then
    echo "L2 トークン: SKIP (トークン未解決: $RINKA_TOKEN_PATH が無ければ rinka-host.sh token で生成)"
  else
    s2="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "${authhdr[@]}" -H 'Origin: https://chat.mistral.ai' -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"ping"}' "$local_url" 2>/dev/null)" || s2="CONNFAIL"
    if [[ "$s2" == "200" || "$s2" == "202" ]]; then
      echo "L2 トークン: OK (200。${rsrc} はhost側の鍵と一致)"
    else
      echo "L2 トークン: FAIL (HTTP $s2) = ${rsrc} とhost側の鍵が不一致"
      echo "  → tokenを再生成したならhostのspawnし直しも必要（起動時に読むため）"
      exit 1
    fi
  fi

  # L3: MCP handshake + tools/list（セッションレス設計なのでinitializeと別POSTでよい）
  if [[ -n "$rtok" ]]; then
    init_body="$(curl -s --max-time 8 -X POST "${authhdr[@]}" -H 'Origin: https://chat.mistral.ai' -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"rinka-diagnose","version":"0"}}}' "$local_url" 2>/dev/null)" || init_body=""
    srv="$(printf '%s' "$init_body" | grep -o '"serverInfo":{[^}]*}' | head -1 || true)"
    if [[ -n "$srv" ]]; then
      echo "L3 handshake: OK (initialize応答 $srv)"
    else
      echo "L3 handshake: FAIL (initialize応答: ${init_body:-空})"
      exit 1
    fi
    list_body="$(curl -s --max-time 8 -X POST "${authhdr[@]}" -H 'Origin: https://chat.mistral.ai' -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' "$local_url" 2>/dev/null)" || list_body=""
    ntools="$(printf '%s' "$list_body" | grep -o '"name":"' | wc -l || true)"
    echo "L3 tools/list: ${ntools} 本（27本なら正常）"
    if [[ "$ntools" -ne 27 ]]; then
      echo "  → host側のツールカタログが27本と一致しません（コード異常。応答: ${list_body:-空}）"
      exit 1
    fi
  fi

  # L4: funnel / 証明書
  if [[ -n "$funnel_url" ]]; then
    s4="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 -X POST "${authhdr[@]}" -H 'Origin: https://chat.mistral.ai' -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"ping"}' "$funnel_url" 2>/dev/null)" || s4="CONNFAIL"
    echo "L4 funnel: $funnel_url → HTTP $s4（200/202=OK・401=トークン不一致・403=Origin経路・CONNFAIL=funnel/host落ち）"
    fhost="$(printf '%s' "$funnel_url" | sed -E 's#https?://([^/]+).*#\1#')"
    if command -v openssl >/dev/null 2>&1 && [[ "$fhost" == *".ts.net" ]]; then
      end="$(echo | openssl s_client -connect "$fhost:443" -servername "$fhost" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)" || end=""
      if [[ -n "$end" ]]; then
        exp_epoch="$(date -d "$end" +%s 2>/dev/null)" || exp_epoch=0
        days=$(( (exp_epoch - $(date +%s)) / 86400 ))
        echo "L4 証明書: $fhost は「$end」まで（残り約 ${days} 日。14日未満は更新トラブルの疑い。ts.netはLet's Encrypt 90日証明書・更新バグの前歴あり）"
      fi
    fi
  else
    echo "L4 funnel: SKIP (funnel URL未指定。serve中なら https://<tailnet>.ts.net/mcp を第2引数に)"
    if command -v tailscale >/dev/null 2>&1; then
      echo "  tailscale funnel status:"
      tailscale funnel status 2>&1 | sed 's/^/    /' || true
    fi
  fi

  # L5: Vibe Work側登録（目視チェックリスト）
  echo "L5 Vibe Work側登録: 目視で確認してください"
  echo "  1. 会話ページを再読込してコネクタを再承認（server側セッションが0 toolsになる既知事例=2026-12-10実害）"
  echo "  2. Vibe Workのコネクタ設定で URL（funnelなら https://<tailnet>.ts.net/mcp）・Bearer を再確認"
  echo "  3. list_connector_tools でツール数を確認（0件なら登録側が原因。L1-L3が緑ならhostは正常）"
  echo "  4. トグルOFF→ON（設定のReconnectも）でhostをspawnし直す"
  exit 0
fi

resolve_node
exec "$NODE_BIN" --experimental-strip-types --no-warnings "$HERE/../src/index.ts"
