#!/usr/bin/env bash
# rinka native host launcher（Firefoxからspawnされる）
#
# 使い方:
#   rinka-host.sh              … host起動（Firefoxが使う。stdin/stdoutはNative Messaging素）
#   rinka-host.sh token        … ~/.config/rinka/token に0600で32字トークンを生成
#   rinka-host.sh macro add/list/show/delete … 名前付きmacroを~/.config/rinka/macros.json（0600）で管理
#                                showは既定でfill/header値をmask。localの--revealだけが原文を表示
#   rinka-host.sh check [URL]  … 接続点検。正トークン+許可Origin（chat.mistral.ai）で
#                                pingを撃ち、応答から原因を分類する（要 curl）:
#                                200/202=hostは正常 / 401=トークン不一致
#                                403=Origin/上流経路 / 404=URLが/mcpに届かない
#                                接続不能=host/上流経路落ち。URL省略時はlocal host
#   rinka-host.sh diagnose [--tailscale] [URL] … 5層復旧診断:
#                                L1 local host到達 → L2 Bearer → L3 handshake＋tools/list
#                                → L4 指定URLの汎用上流経路 → L5 Vibe Work側登録
#                                --tailscaleだけがfunnel statusと*.ts.net証明書を検査する。
#                                応答本文とBearerは表示せず、redirectも追わない。
#
# Node 22（--experimental-strip-types）必須。tsx等の依存ゼロ。
# RINKA_NODEには絶対pathの実行fileを指定できる。launcherだけで消費し、hostへは渡さない。

set -euo pipefail

# URL検査とloopback既定で使うscheme。遠隔HTTPはvalidate_diagnostic_urlが拒否する。
readonly http_scheme="http"
readonly https_scheme="https"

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

# 診断URLはlocal HTTPか遠隔HTTPSだけに限定し、資格情報をURLへ埋め込ませない。
validate_diagnostic_url() {
  local url="$1" rest authority host port after
  port=""
  if [[ "$url" != "${http_scheme}://"* && "$url" != "${https_scheme}://"* ]]; then
    echo "rinka: URLは絶対HTTP(S)で指定してください" >&2
    return 1
  fi
  if [[ "$url" == *\?* || "$url" == *\#* ]]; then
    echo "rinka: URLのquery・fragmentは拒否します" >&2
    return 1
  fi
  if [[ "$url" =~ [[:space:]] || "$url" =~ [[:cntrl:]] || "$url" == *\\* ]]; then
    echo "rinka: URLの空白・制御文字・backslashは拒否します" >&2
    return 1
  fi
  rest="${url#*://}"
  authority="${rest%%/*}"
  if [[ -z "$authority" ]]; then
    echo "rinka: URLのhostが空です" >&2
    return 1
  fi
  if [[ "$authority" == *@* ]]; then
    echo "rinka: URLのuserinfoは拒否します" >&2
    return 1
  fi
  host="$authority"
  if [[ "$authority" == \[* ]]; then
    if [[ "$authority" != *\]* ]]; then
      echo "rinka: IPv6 URLのbracketが閉じていません" >&2
      return 1
    fi
    after="${authority#*]}"
    if [[ -n "$after" && "$after" != :* ]]; then
      echo "rinka: IPv6 URLのport指定が不正です" >&2
      return 1
    fi
    if [[ "$after" == :* ]]; then port="${after#:}"; fi
    host="${authority%%]*}"
    host="${host}]"
  elif [[ "$authority" == *:* ]]; then
    host="${authority%:*}"
    port="${authority##*:}"
    if [[ -z "$host" || "$host" == *:* ]]; then
      echo "rinka: URLのhost/port指定が不正です" >&2
      return 1
    fi
  fi
  if [[ -n "$port" ]]; then
    if [[ ! "$port" =~ ^[0-9]+$ || ${#port} -gt 5 ]]; then
      echo "rinka: URLのportは1〜65535の整数で指定してください" >&2
      return 1
    fi
    if (( 10#$port < 1 || 10#$port > 65535 )); then
      echo "rinka: URLのportは1〜65535の整数で指定してください" >&2
      return 1
    fi
  fi
  if [[ "$url" == "${http_scheme}://"* && "$host" != "localhost" && "$host" != "127.0.0.1" && "$host" != "[::1]" ]]; then
    echo "rinka: local以外のHTTPは拒否します。遠隔URLはHTTPSを指定してください" >&2
    return 1
  fi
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
  shift
  if (( $# > 1 )); then
    echo "使い方: rinka-host.sh check [URL]" >&2
    exit 64
  fi
  # host/portは config.ts と同じ既定（127.0.0.1 / 8765）。::1 はURL組み立てのためだけ括る。
  rhost="${RINKA_HOST:-127.0.0.1}"
  if [[ "$rhost" == *:* ]]; then rhost="[$rhost]"; fi
  rurl="${1:-${http_scheme}://${rhost}:${RINKA_PORT:-8765}/mcp}" # NOSONAR (shell:S5332): HTTP is accepted only for loopback; validate_diagnostic_url rejects every other HTTP host.
  validate_diagnostic_url "$rurl" || exit 64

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
  rstatus="$(curl -q -s -o /dev/null -w '%{http_code}' --max-time 8 \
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
    echo "rinka: check → $rurl へ接続できません（curl終了コード ${curl_rc}）＝ host/上流経路落ち"
    echo "  トグルがOFFならONに。上流経路を使うならproxy側の状態を確認"
    echo "  Tailscale固有の検査は diagnose --tailscale [URL] を使う"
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
      echo "rinka: check → 403。Origin/上流経路の問題です（許可Origin・上流proxyのURLとリスナーを確認）"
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
  shift
  tailscale_mode=0
  if [[ "${1:-}" == "--tailscale" ]]; then
    tailscale_mode=1
    shift
  fi
  if (( $# > 1 )); then
    echo "使い方: rinka-host.sh diagnose [--tailscale] [URL]" >&2
    exit 64
  fi
  # L1〜L3はlocal host、L4は指定した汎用上流URLを検査する。
  # Tailscale statusとts.net証明書は--tailscaleを明示した時だけ読む。
  rhost="${RINKA_HOST:-127.0.0.1}"
  if [[ "$rhost" == *:* ]]; then rhost="[$rhost]"; fi
  local_url="${http_scheme}://${rhost}:${RINKA_PORT:-8765}/mcp" # NOSONAR (shell:S5332): loopback-only HTTP; validate_diagnostic_url rejects every non-loopback HTTP host.
  upstream_url="${1:-}"
  validate_diagnostic_url "$local_url" || exit 64
  if [[ -n "$upstream_url" ]]; then validate_diagnostic_url "$upstream_url" || exit 64; fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "rinka: diagnose → curl が見つかりません。インストールしてください" >&2
    exit 1
  fi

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
  s1="$(curl -q -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Authorization: Bearer diagnose-dummy' -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"ping"}' "$local_url" 2>/dev/null)" || s1="CONNFAIL"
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
    s2="$(curl -q -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "${authhdr[@]}" -H 'Origin: https://chat.mistral.ai' -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"ping"}' "$local_url" 2>/dev/null)" || s2="CONNFAIL"
    if [[ "$s2" == "200" || "$s2" == "202" ]]; then
      echo "L2 トークン: OK (HTTP $s2。${rsrc} はhost側の鍵と一致)"
    else
      echo "L2 トークン: FAIL (HTTP $s2) = ${rsrc} とhost側の鍵が不一致"
      echo "  → tokenを再生成したならhostのspawnし直しも必要（起動時に読むため）"
      exit 1
    fi
  fi

  # L3: MCP handshake + tools/list（セッションレス設計なのでinitializeと別POSTでよい）
  if [[ -n "$rtok" ]]; then
    init_body="$(curl -q -s --max-time 8 -X POST "${authhdr[@]}" -H 'Origin: https://chat.mistral.ai' -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"rinka-diagnose","version":"0"}}}' "$local_url" 2>/dev/null)" || init_body=""
    srv="$(printf '%s' "$init_body" | grep -o '"serverInfo":{[^}]*}' | head -1 || true)"
    if [[ -n "$srv" ]]; then
      echo "L3 handshake: OK (initialize応答のserverInfoを確認。応答本文は表示しない)"
    else
      echo "L3 handshake: FAIL (initialize応答にserverInfoがありません。応答本文は表示しない)"
      exit 1
    fi
    list_body="$(curl -q -s --max-time 8 -X POST "${authhdr[@]}" -H 'Origin: https://chat.mistral.ai' -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' "$local_url" 2>/dev/null)" || list_body=""
    ntools="$(printf '%s' "$list_body" | grep -o '"name":"' | wc -l || true)"
    echo "L3 tools/list: ${ntools} 本（27本なら正常）"
    if [[ "$ntools" -ne 27 ]]; then
      echo "  → host側のツールカタログが27本と一致しません（コード異常。応答本文は表示しない）"
      exit 1
    fi
  fi

  show_tailscale_status() {
    echo "  tailscale funnel status:"
    if command -v tailscale >/dev/null 2>&1; then
      tailscale funnel status 2>&1 | sed 's/^/    /' || true
    else
      echo "    tailscale commandが見つかりません"
    fi
  }

  # L4: 汎用上流経路。Tailscale固有の検査は明示フラグだけに限定する。
  if [[ -n "$upstream_url" ]]; then
    s4="$(curl -q -s -o /dev/null -w '%{http_code}' --max-time 8 -X POST "${authhdr[@]}" -H 'Origin: https://chat.mistral.ai' -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"ping"}' "$upstream_url" 2>/dev/null)" || s4="CONNFAIL"
    if [[ "$tailscale_mode" -eq 1 ]]; then
      echo "L4 Tailscale: $upstream_url → HTTP $s4（200/202=OK・401=トークン不一致・403=Origin経路・CONNFAIL=host/上流経路落ち）"
      show_tailscale_status
      fhost="${upstream_url#*://}"
      fhost="${fhost%%/*}"
      fhost="${fhost%%:*}"
      if command -v openssl >/dev/null 2>&1 && [[ "$fhost" == *.ts.net ]]; then
        end="$(echo | openssl s_client -connect "$fhost:443" -servername "$fhost" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)" || end=""
        if [[ -n "$end" ]]; then
          exp_epoch="$(date -d "$end" +%s 2>/dev/null)" || exp_epoch=0
          days=$(( (exp_epoch - $(date +%s)) / 86400 ))
          echo "L4 Tailscale証明書: $fhost の残り約 ${days} 日（14日未満は更新トラブルの疑い）"
        fi
      fi
    else
      echo "L4 上流経路: $upstream_url → HTTP $s4（200/202=OK・401=トークン不一致・403=Origin経路・CONNFAIL=host/上流経路落ち）"
    fi
  elif [[ "$tailscale_mode" -eq 1 ]]; then
    echo "L4 Tailscale: URL未指定（statusだけを検査）"
    show_tailscale_status
  else
    echo "L4 上流経路: SKIP (URL未指定。汎用proxy等のURLを引数に指定)"
  fi

  # L5: Vibe Work側登録（目視チェックリスト）
  echo "L5 Vibe Work側登録: 目視で確認してください"
  echo "  1. 会話ページを再読込してコネクタを再承認（server側セッションが0 toolsになる既知事例=2026-12-10実害）"
  echo "  2. Vibe Workのコネクタ設定で登録URL・Bearerを再確認"
  echo "  3. list_connector_tools でツール数を確認（0件なら登録側が原因。L1-L3が緑ならhostは正常）"
  echo "  4. トグルOFF→ON（設定のReconnectも）でhostをspawnし直す"
  exit 0
fi

resolve_node
exec "$NODE_BIN" --experimental-strip-types --no-warnings "$HERE/../src/index.ts"
