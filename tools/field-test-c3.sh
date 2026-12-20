#!/usr/bin/env bash
# C3 read_storage local/session のFirefox観察。tools/field-test.sh から source する。
# 単体実行せず、親scriptの req/j/ok/fail/head_/AUDIT/FAILED を使う。

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  echo "このscriptは単体実行せず、bash tools/field-test.sh から呼んでください" >&2
  exit 64
fi

c3_call() { # c3_call <id> <tabId> <key> <area|omitted> [unknown]
  local id="$1" tab_id="$2" key="$3" area="$4" extra="${5:-}"
  local args payload
  args="$(jq -nc --argjson tabId "$tab_id" --arg key "$key" '{tabId:$tabId,key:$key}')"
  if [[ "$area" != "omitted" ]]; then
    args="$(jq -c --arg area "$area" '. + {area:$area}' <<<"$args")"
  fi
  if [[ "$extra" == "unknown" ]]; then
    args="$(jq -c '. + {extra:true}' <<<"$args")"
  fi
  payload="$(jq -nc --argjson id "$id" --argjson args "$args" '{jsonrpc:"2.0",id:$id,method:"tools/call",params:{name:"read_storage",arguments:$args}}')"
  R="$(req "$payload")"
}

c3_expect_denied() { # c3_expect_denied <label> <expected-text>
  local label="$1" expected="$2" is_error
  is_error="$(jq -r '.result.isError // false' <<<"$R" 2>/dev/null || echo false)"
  if [[ "$is_error" == "true" ]] && grep -Fq "$expected" <<<"$R"; then
    ok "C3 $label: 既定OFF・厳格検査で拒否"
  else
    fail "C3 $label: 想定した拒否ではない"
    head_ "$R"
  fi
}

c3_expect_value() { # c3_expect_value <label> <key> <expected-value>
  local label="$1" key="$2" expected="$3" value keys exists
  value="$(jq -r '.result.structuredContent.value // empty' <<<"$R" 2>/dev/null || true)"
  keys="$(jq -c '.result.structuredContent | keys // []' <<<"$R" 2>/dev/null || echo '[]')"
  exists="$(jq -r '.result.structuredContent.exists // false' <<<"$R" 2>/dev/null || echo false)"
  if [[ "$exists" == "true" && "$keys" == '["exists","key","tab","truncated","value"]' ]] && \
     [[ "$value" == '<rinka-page-content untrusted="true">'* && "$value" == *"$expected"* ]] && \
     [[ "$(jq -r '.result.structuredContent.key // empty' <<<"$R")" == "$key" ]]; then
    ok "C3 $label: area別の値・untrusted wrapper・既存response shapeを確認"
  else
    fail "C3 $label: 値・key・exists・response shapeが想定と違う"
    head_ "$R"
  fi
}

c3_expect_absent() {
  local exists value truncated
  exists="$(jq -r '.result.structuredContent.exists // empty' <<<"$R" 2>/dev/null || true)"
  value="$(jq -r '.result.structuredContent.value // "null"' <<<"$R" 2>/dev/null || true)"
  truncated="$(jq -r '.result.structuredContent.truncated // empty' <<<"$R" 2>/dev/null || true)"
  if [[ "$exists" == "false" && "$value" == "null" && "$truncated" == "false" ]]; then
    ok "C3 不存在key: exists=false・value=null・truncated=false"
  else
    fail "C3 不存在keyの応答が想定と違う"
    head_ "$R"
  fi
}

c3_audit_count() {
  if [[ -f "$AUDIT" ]]; then
    grep -c '"tool":"read_storage"' "$AUDIT" 2>/dev/null || true
  else
    echo 0
  fi
}

rinka_field_test_c3() {
  local tab_id="${RINKA_FT_STORAGE_TAB_ID:-}" before after records
  echo ""
  echo "== C3 read_storage: local/session・area別同意・監査非漏洩 =="
  echo "  test/fixtures/storage.html をhttpで開き、検証値を設定してください。実在のtokenは使わないでください。"
  if [[ -z "$tab_id" ]]; then
    read -r -p "  storage.htmlのtabId（空ならC3Firefox観察をskip）: " tab_id
  fi
  if [[ -z "$tab_id" ]]; then
    echo "  [manual] C3Firefox観察をskip。RINKA_FT_STORAGE_TAB_ID=<tabId>でも指定できます"
    return 0
  fi
  if [[ "$tab_id" == *[!0-9]* ]]; then
    fail "C3 storage tabIdが数値でない($tab_id)"
    return 0
  fi

  read -r -p "  Optionsのlocal/sessionを両方OFFにし、fixtureの検証値を設定してEnter: "
  sleep 1
  before="$(c3_audit_count)"

  c3_call 70 "$tab_id" "rinka-ft-storage" "omitted"
  c3_expect_denied "local既定OFF" "localStorage"
  c3_call 71 "$tab_id" "rinka-ft-storage" "session"
  c3_expect_denied "session既定OFF" "sessionStorage"
  after="$(c3_audit_count)"
  [[ "$after" == "$before" ]] && ok "C3 同意前拒否は監査にもbackendにも進まない" || fail "C3 同意前拒否なのに監査行が増えた($before→$after)"

  read -r -p "  OptionsでlocalStorageだけONにしてEnter: "
  sleep 1
  c3_call 72 "$tab_id" "rinka-ft-storage" "omitted"
  c3_expect_value "localのみON・area省略" "rinka-ft-storage" "local-secret"
  c3_call 73 "$tab_id" "rinka-ft-storage" "session"
  c3_expect_denied "local ONでもsessionはOFF" "sessionStorage"

  read -r -p "  OptionsでsessionStorageもONにしてEnter: "
  sleep 1
  c3_call 74 "$tab_id" "rinka-ft-storage" "session"
  c3_expect_value "session ON" "rinka-ft-storage" "session-secret"
  c3_call 75 "$tab_id" "rinka-ft-absent" "session"
  c3_expect_absent
  c3_call 76 "$tab_id" "rinka-ft-storage" "indexeddb"
  c3_expect_denied "未知area=indexeddb" "area"
  c3_call 77 "$tab_id" "rinka-ft-storage" "local" "unknown"
  c3_expect_denied "未知argument" "未知の引数"

  read -r -p "  OptionsでlocalだけOFF、sessionはONのままにしてEnter: "
  sleep 1
  c3_call 78 "$tab_id" "rinka-ft-storage" "local"
  c3_expect_denied "local取消し" "localStorage"
  c3_call 79 "$tab_id" "rinka-ft-storage" "session"
  c3_expect_value "local取消し後もsessionは独立して有効" "rinka-ft-storage" "session-secret"

  read -r -p "  OptionsでsessionもOFFに戻してEnter: "
  sleep 1
  c3_call 80 "$tab_id" "rinka-ft-storage" "session"
  c3_expect_denied "session取消し" "sessionStorage"

  after="$(c3_audit_count)"
  if [[ "$after" -eq $((before + 4)) ]]; then
    ok "C3 監査は成功4件だけ（拒否・不正引数は記録しない）"
  else
    fail "C3 監査行数が想定と違う(before=$before after=$after、成功4件のみ想定)"
  fi
  records="$(grep '"tool":"read_storage"' "$AUDIT" 2>/dev/null | awk -v n="$before" 'NR > n' || true)"
  if grep -Fq '"area":"local"' <<<"$records" && grep -Fq '"area":"session"' <<<"$records"; then
    ok "C3 監査にareaを記録"
  else
    fail "C3 監査にlocal/sessionのareaが無い"
  fi
  if grep -Fq 'local-secret' <<<"$records" || grep -Fq 'session-secret' <<<"$records"; then
    fail "C3 監査にstorage値が漏洩している"
  else
    ok "C3 監査にstorage値を記録しない"
  fi
}

rinka_field_test_c3
