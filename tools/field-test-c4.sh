#!/usr/bin/env bash
# C4 read_storage cookie のFirefox観察。tools/field-test.sh から source する。
# 単体実行せず、親scriptの req/j/ok/fail/head_/AUDIT/FAILED を使う。

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  echo "このscriptは単体実行せず、bash tools/field-test.sh から呼んでください" >&2
  exit 64
fi

c4_call() { # c4_call <id> <tabId> <key> <area>
  local id="$1" tab_id="$2" key="$3" area="$4"
  local args payload
  args="$(jq -nc --argjson tabId "$tab_id" --arg key "$key" --arg area "$area" '{tabId:$tabId,key:$key,area:$area}')"
  payload="$(jq -nc --argjson id "$id" --argjson args "$args" '{jsonrpc:"2.0",id:$id,method:"tools/call",params:{name:"read_storage",arguments:$args}}')"
  R="$(req "$payload")"
}

c4_expect_denied() { # c4_expect_denied <label> <expected-text>
  local label="$1" expected="$2" is_error
  is_error="$(jq -r '.result.isError // false' <<<"$R" 2>/dev/null || echo false)"
  if [[ "$is_error" == "true" ]] && grep -Fq "$expected" <<<"$R"; then
    ok "C4 $label: 既定OFF・厳格検査で拒否"
  else
    fail "C4 $label: 想定した拒否ではない"
    head_ "$R"
  fi
}

c4_expect_value() { # c4_expect_value <label> <key> <expected-raw-value>
  local label="$1" key="$2" expected="$3" value keys exists area expected_wrap
  value="$(jq -r '.result.structuredContent.value // empty' <<<"$R" 2>/dev/null || true)"
  keys="$(jq -c '.result.structuredContent | keys // []' <<<"$R" 2>/dev/null || echo '[]')"
  exists="$(jq -r '.result.structuredContent.exists // false' <<<"$R" 2>/dev/null || echo false)"
  area="$(jq -r '.result.structuredContent.area // empty' <<<"$R" 2>/dev/null || true)"
  expected_wrap="$(printf '<rinka-page-content untrusted="true">\n%s\n</rinka-page-content>' "$expected")"
  if [[ "$exists" == "true" && "$area" == "cookie" && "$keys" == '["exists","key","tab","truncated","value"]' ]] && \
     [[ "$value" == "$expected_wrap" ]] && \
     [[ "$(jq -r '.result.structuredContent.key // empty' <<<"$R")" == "$key" ]]; then
    ok "C4 $label: raw value・untrusted wrapper・既存response shapeを確認"
  else
    fail "C4 $label: 値・key・area・exists・response shapeが想定と違う"
    head_ "$R"
  fi
}

c4_expect_absent() {
  local exists value truncated area
  exists="$(jq -r '.result.structuredContent.exists // empty' <<<"$R" 2>/dev/null || true)"
  value="$(jq -r '.result.structuredContent.value // "null"' <<<"$R" 2>/dev/null || true)"
  truncated="$(jq -r '.result.structuredContent.truncated // empty' <<<"$R" 2>/dev/null || true)"
  area="$(jq -r '.result.structuredContent.area // empty' <<<"$R" 2>/dev/null || true)"
  if [[ "$exists" == "false" && "$value" == "null" && "$truncated" == "false" && "$area" == "cookie" ]]; then
    ok "C4 不存在name: exists=false・value=null・truncated=false"
  else
    fail "C4 不存在nameの応答が想定と違う"
    head_ "$R"
  fi
}

c4_audit_count() {
  if [[ -f "$AUDIT" ]]; then
    grep -c '"tool":"read_storage"' "$AUDIT" 2>/dev/null || true
  else
    echo 0
  fi
}

rinka_field_test_c4() {
  local tab_id="${RINKA_FT_COOKIE_TAB_ID:-${RINKA_FT_STORAGE_TAB_ID:-}}" before after records
  echo ""
  echo "== C4 read_storage: document.cookie・独立同意・監査非漏洩 =="
  echo "  test/fixtures/storage.html をhttpで開き、検証値を設定してください。実在のtokenは使わないでください。"
  if [[ -z "$tab_id" ]]; then
    read -r -p "  storage.htmlのtabId（空ならC4Firefox観察をskip）: " tab_id
  fi
  if [[ -z "$tab_id" ]]; then
    echo "  [manual] C4Firefox観察をskip。RINKA_FT_COOKIE_TAB_ID=<tabId>でも指定できます"
    return 0
  fi
  if [[ "$tab_id" == *[!0-9]* ]]; then
    fail "C4 cookie tabIdが数値でない($tab_id)"
    return 0
  fi

  read -r -p "  Optionsのlocal/session/cookieをすべてOFFにし、fixtureの検証値を設定してEnter: "
  sleep 1
  before="$(c4_audit_count)"

  c4_call 90 "$tab_id" "rinka-ft-cookie" "cookie"
  c4_expect_denied "cookie既定OFF" "cookie"
  c4_call 91 "$tab_id" "rinka-ft-storage" "local"
  c4_expect_denied "localも独立してOFF" "localStorage"
  after="$(c4_audit_count)"
  [[ "$after" == "$before" ]] && ok "C4 同意前拒否は監査にもbackendにも進まない" || fail "C4 同意前拒否なのに監査行が増えた($before→$after)"

  read -r -p "  OptionsでcookieだけONにしてEnter: "
  sleep 1
  c4_call 92 "$tab_id" "rinka-ft-cookie" "cookie"
  c4_expect_value "cookieのみON・percent encodingと追加=を保持" "rinka-ft-cookie" 'cookie%20secret=='
  c4_call 93 "$tab_id" "rinka-ft-empty" "cookie"
  c4_expect_value "空valueは存在として返す" "rinka-ft-empty" ""
  c4_call 94 "$tab_id" "rinka-ft-absent" "cookie"
  c4_expect_absent
  c4_call 95 "$tab_id" "rinka-ft-storage" "local"
  c4_expect_denied "cookie ONでもlocalはOFF" "localStorage"

  read -r -p "  OptionsでcookieだけOFFに戻してEnter: "
  sleep 1
  c4_call 96 "$tab_id" "rinka-ft-cookie" "cookie"
  c4_expect_denied "cookie取消し" "cookie"

  after="$(c4_audit_count)"
  if [[ "$after" -eq $((before + 3)) ]]; then
    ok "C4 監査は成功3件だけ（拒否・不正引数は記録しない）"
  else
    fail "C4 監査行数が想定と違う(before=$before after=$after、成功3件のみ想定)"
  fi
  records="$(grep '"tool":"read_storage"' "$AUDIT" 2>/dev/null | awk -v n="$before" 'NR > n' || true)"
  if grep -Fq '"area":"cookie"' <<<"$records"; then
    ok "C4 監査にcookie areaを記録"
  else
    fail "C4 監査にcookie areaが無い"
  fi
  if grep -Fq 'cookie%20secret==' <<<"$records" || grep -Fq 'cookie-secret' <<<"$records"; then
    fail "C4 監査にcookie値が漏洩している"
  else
    ok "C4 監査にcookie値を記録しない"
  fi
}

rinka_field_test_c4
