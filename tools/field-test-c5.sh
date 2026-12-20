#!/usr/bin/env bash
# C5 read_storage IndexedDB のFirefox観察。tools/field-test.sh から source する。
# 単体実行せず、親scriptの req/ok/fail/head_/AUDIT/FAILED を使う。

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  echo "このscriptは単体実行せず、bash tools/field-test.sh から呼んでください" >&2
  exit 64
fi

c5_call() { # c5_call <id> <tabId> <key> <area> <database> <store>
  local id="$1" tab_id="$2" key="$3" area="$4" database="$5" store="$6"
  local args payload
  if [[ "$area" == "indexeddb" ]]; then
    args="$(jq -nc --argjson tabId "$tab_id" --arg key "$key" --arg area "$area" --arg database "$database" --arg store "$store" '{tabId:$tabId,key:$key,area:$area,database:$database,store:$store}')"
  else
    args="$(jq -nc --argjson tabId "$tab_id" --arg key "$key" --arg area "$area" '{tabId:$tabId,key:$key,area:$area}')"
  fi
  payload="$(jq -nc --argjson id "$id" --argjson args "$args" '{jsonrpc:"2.0",id:$id,method:"tools/call",params:{name:"read_storage",arguments:$args}}')"
  R="$(req "$payload")"
}

c5_expect_denied() { # c5_expect_denied <label> <expected-text>
  local label="$1" expected="$2" is_error
  is_error="$(jq -r '.result.isError // false' <<<"$R" 2>/dev/null || echo false)"
  if [[ "$is_error" == "true" ]] && grep -Fq "$expected" <<<"$R"; then
    ok "C5 $label: 既定OFF・厳格検査で拒否"
  else
    fail "C5 $label: 想定した拒否ではない"
    head_ "$R"
  fi
}

c5_response_keys() {
  jq -c '.result.structuredContent | keys // []' <<<"$R" 2>/dev/null || echo '[]'
}

c5_expect_value() { # c5_expect_value <label> <key> <expected-raw-value>
  local label="$1" key="$2" expected="$3" value keys exists expected_wrap
  value="$(jq -r '.result.structuredContent.value // empty' <<<"$R" 2>/dev/null || true)"
  keys="$(c5_response_keys)"
  exists="$(jq -r '.result.structuredContent.exists // false' <<<"$R" 2>/dev/null || echo false)"
  expected_wrap="$(printf '<rinka-page-content untrusted="true">\n%s\n</rinka-page-content>' "$expected")"
  if [[ "$exists" == "true" && "$keys" == '["exists","key","tab","truncated","value"]' ]] && \
     [[ "$value" == "$expected_wrap" ]] && \
     [[ "$(jq -r '.result.structuredContent.key // empty' <<<"$R")" == "$key" ]]; then
    ok "C5 $label: 値・untrusted wrapper・既存5欄response shapeを確認"
  else
    fail "C5 $label: 値・key・exists・response shapeが想定と違う"
    head_ "$R"
  fi
}

c5_expect_absent() {
  local exists value truncated keys
  exists="$(jq -r '.result.structuredContent.exists // empty' <<<"$R" 2>/dev/null || true)"
  value="$(jq -r '.result.structuredContent.value // "null"' <<<"$R" 2>/dev/null || true)"
  truncated="$(jq -r '.result.structuredContent.truncated // empty' <<<"$R" 2>/dev/null || true)"
  keys="$(c5_response_keys)"
  if [[ "$exists" == "false" && "$value" == "null" && "$truncated" == "false" && "$keys" == '["exists","key","tab","truncated","value"]' ]]; then
    ok "C5 不存在record: exists=false・value=null・truncated=false・既存5欄"
  else
    fail "C5 不存在recordの応答が想定と違う"
    head_ "$R"
  fi
}

c5_audit_count() {
  if [[ -f "$AUDIT" ]]; then
    grep -c '"tool":"read_storage"' "$AUDIT" 2>/dev/null || true
  else
    echo 0
  fi
}

rinka_field_test_c5() {
  local tab_id="${RINKA_FT_INDEXEDDB_TAB_ID:-${RINKA_FT_STORAGE_TAB_ID:-}}" before after records
  echo ""
  echo "== C5 read_storage: IndexedDB・独立同意・監査非漏洩 =="
  echo "  test/fixtures/storage.html をhttpで開き、setup-idbとcheck-idbで検証値を確認してください。実在のtokenは使わないでください。"
  echo "  [manual] 存在しないDBはopenせずexists:false、存在しないstoreはhonest errorも確認してください。"
  if [[ -z "$tab_id" ]]; then
    read -r -p "  storage.htmlのtabId（空ならC5Firefox観察をskip）: " tab_id
  fi
  if [[ -z "$tab_id" ]]; then
    echo "  [manual] C5Firefox観察をskip。RINKA_FT_INDEXEDDB_TAB_ID=<tabId>でも指定できます"
    return 0
  fi
  if [[ "$tab_id" == *[!0-9]* ]]; then
    fail "C5 IndexedDB tabIdが数値でない($tab_id)"
    return 0
  fi

  read -r -p "  Optionsのlocal/session/cookie/IndexedDBをすべてOFFにし、fixtureのsetup-idbとcheck-idbを実行してEnter: "
  sleep 1
  before="$(c5_audit_count)"

  c5_call 100 "$tab_id" "rinka-ft-object-idb" "indexeddb" "rinka-ft-idb" "records"
  c5_expect_denied "IndexedDB既定OFF" "IndexedDB"
  c5_call 101 "$tab_id" "rinka-ft-storage" "local" "" ""
  c5_expect_denied "localも独立してOFF" "localStorage"
  after="$(c5_audit_count)"
  [[ "$after" == "$before" ]] && ok "C5 同意前拒否は監査にもbackendにも進まない" || fail "C5 同意前拒否なのに監査行が増えた($before→$after)"

  read -r -p "  OptionsでIndexedDBだけONにしてEnter: "
  sleep 1
  c5_call 102 "$tab_id" "rinka-ft-object-idb" "indexeddb" "rinka-ft-idb" "records"
  c5_expect_value "objectはJSON文字列" "rinka-ft-object-idb" '{"message":"idb-secret","nested":{"ok":true}}'
  c5_call 103 "$tab_id" "rinka-ft-empty-idb" "indexeddb" "rinka-ft-idb" "records"
  c5_expect_value "空stringは存在として返す" "rinka-ft-empty-idb" ""
  c5_call 104 "$tab_id" "rinka-ft-absent-idb" "indexeddb" "rinka-ft-idb" "records"
  c5_expect_absent
  c5_call 105 "$tab_id" "rinka-ft-storage" "local" "" ""
  c5_expect_denied "IndexedDB ONでもlocalはOFF" "localStorage"

  read -r -p "  OptionsでIndexedDBだけOFFに戻してEnter: "
  sleep 1
  c5_call 106 "$tab_id" "rinka-ft-object-idb" "indexeddb" "rinka-ft-idb" "records"
  c5_expect_denied "IndexedDB取消し" "IndexedDB"

  after="$(c5_audit_count)"
  if [[ "$after" -eq $((before + 3)) ]]; then
    ok "C5 監査はbackendへ進んだ3件だけ（同意前拒否は記録しない）"
  else
    fail "C5 監査行数が想定と違う(before=$before after=$after、3件のみ想定)"
  fi
  records="$(grep '"tool":"read_storage"' "$AUDIT" 2>/dev/null | awk -v n="$before" 'NR > n' || true)"
  if grep -Fq '"area":"indexeddb"' <<<"$records" && grep -Fq '"database":"rinka-ft-idb"' <<<"$records" && grep -Fq '"store":"records"' <<<"$records"; then
    ok "C5 監査にarea・database・storeを記録"
  else
    fail "C5 監査にarea・database・storeが無い"
  fi
  if grep -Fq 'idb-secret' <<<"$records" || grep -Fq 'nested' <<<"$records"; then
    fail "C5 監査にIndexedDB値が漏洩している"
  else
    ok "C5 監査にIndexedDB値を記録しない"
  fi
}

rinka_field_test_c5
