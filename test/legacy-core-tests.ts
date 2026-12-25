/**
 * rinka test/legacy-core-tests.ts: 既存110件の分割登録module。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NATIVE_FRAME_MAX, createNativeReader, encodeNativeFrame } from "../native-host/src/native.ts";
import { BACKEND_CALL_TIMEOUT_MS, createAddonBackend } from "../native-host/src/backend.ts";
import { loadToken, validateEnvironment } from "../native-host/src/config.ts";
import { createAudit } from "../native-host/src/audit.ts";
import { TOOLS, callTool, wrapUntrusted, isWriteTool } from "../native-host/src/tools.ts";
import { tmp, TOKEN, fail, expectString, expectNumber, expectRecord, expectArray, testConfig, createFakeBackend, fixedClock, toolDeps, toolDeps2 } from "./helpers/legacy-context.ts";

export const registerLegacyCoreTests = (): void => {
  // ============ 1. Native Messaging framing ============

  test("framing: encode/decode 往復", () => {
    const frame = encodeNativeFrame('{"t":"ready","port":8765}');
    const out = createNativeReader().push(frame);
    assert.equal(out.length, 1);
    assert.equal(out[0], '{"t":"ready","port":8765}');
  });

  test("framing: 分割受信", () => {
    const frame = encodeNativeFrame(JSON.stringify({ hello: "world" }));
    const r = createNativeReader();
    assert.equal(r.push(frame.subarray(0, 3)).length, 0, "前半では未完成");
    const b = r.push(frame.subarray(3));
    assert.equal(b.length, 1, "後半で完成");
    assert.equal(expectRecord(JSON.parse(b[0]), "hello frame").hello, "world");
  });

  test("framing: 連続フレーム", () => {
    const r = createNativeReader();
    const out = r.push(Buffer.concat([encodeNativeFrame("1"), encodeNativeFrame("2"), encodeNativeFrame("3")]));
    assert.equal(out.join(","), "1,2,3");
  });

  test("framing: 32MB超フレーム拒否", () => {
    const r = createNativeReader();
    const head = Buffer.alloc(4);
    head.writeUInt32LE(NATIVE_FRAME_MAX + 1, 0);
    assert.throws(() => r.push(head), "NATIVE_FRAME_MAX超でthrowすべき");
  });

  // ============ 2. AddonBackend ============

  test("backend: captureはresp1通でbase64を受け取る（chunkなし）", async () => {
    const sent: Record<string, unknown>[] = [];
    const b = createAddonBackend((o) => {
      sent.push(o);
    });
    const p = b.screenshot(7);
    assert.equal(expectString(expectRecord(sent[0], "req").cmd, "cmd"), "tabs/capture");
    const id = expectNumber(expectRecord(sent[0], "req").id, "req.id");
    b.onMessage({ t: "resp", id, ok: true, result: { tab: { tabId: 7, url: "https://example.invalid/a", title: "例", active: true }, base64: "QUJDRUZH" } });
    const r = await p;
    assert.equal(r.base64, "QUJDRUZH");
    assert.equal(r.tab.tabId, 7);
  });

  test("backend: respエラーはreject", async () => {
    const b = createAddonBackend(() => {});
    const p = b.readTab(7);
    p.catch(() => {}); // unhandled回避
    b.onMessage({ t: "resp", id: 1, ok: false, error: "タブがない" });
    await assert.rejects(p, /タブがない/, "エラー文が伝わるべき");
  });

  test("backend: listTabsはtabs配列検査（fail-closed）", async () => {
    const b = createAddonBackend(() => {});
    const p = b.listTabs();
    p.catch(() => {});
    b.onMessage({ t: "resp", id: 1, ok: true, result: {} }); // tabs無し
    await assert.rejects(p, "tabsが無ければfail-closed");
  });

  test("backend: タブ情報の検査強化: 4欄とも検証（fail-closed）", async () => {
    const b = createAddonBackend(() => {});
    const p = b.closeTab(9);
    p.catch(() => {});
    // url/title/activeが欠けた応答は、id検査だけの受入れより厳しく弾く
    b.onMessage({ t: "resp", id: 1, ok: true, result: { tab: { tabId: 9 } } });
    await assert.rejects(p, /fail-closed/, "TabInfo4欄検査で弾くべき");
  });

  test("backend: タイムアウト定数は15秒", () => {
    assert.equal(BACKEND_CALL_TIMEOUT_MS, 15000);
  });

  // ============ 3. config ============

  test("config: RINKA_TOKEN envでOK", () => {
    const c = validateEnvironment({ RINKA_TOKEN: TOKEN }, tmp);
    assert.equal(c.token, TOKEN);
    assert.equal(c.host, "127.0.0.1");
    assert.equal(c.port, 8765);
  });

  test("config: 0600トークンファイルをloadTokenが読む", () => {
    const dir = join(tmp, "tok60");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "token");
    writeFileSync(path, TOKEN, { mode: 0o600 });
    assert.equal(loadToken({ RINKA_TOKEN_PATH: path }, dir), TOKEN);
  });

  test("config: 0644トークンファイルは拒否", () => {
    const dir = join(tmp, "tok64");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "token");
    writeFileSync(path, TOKEN, { mode: 0o644 });
    assert.throws(() => loadToken({ RINKA_TOKEN_PATH: path }, dir), /権限/, "権限緩いトークンファイルは拒否すべき");
  });

  test("config: トークン不在は/token/入りエラー", () => {
    const dir = join(tmp, "tokMissing");
    mkdirSync(dir, { recursive: true });
    assert.throws(() => loadToken({}, dir), /token/, "案内に行き先が要る");
  });

  test("config: 未知RINKA_*は拒否", () => {
    assert.throws(() => validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_EVIL: "1" }, tmp), /RINKA_EVIL/, "未知envは拒否すべき");
  });

  test("config: RINKA_PORT 範囲外は拒否・0許可", () => {
    assert.throws(() => validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_PORT: "99999" }, tmp), "65535超は拒否");
    assert.equal(validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_PORT: "0" }, tmp).port, 0, "port 0可");
  });

  test("config: RINKA_HOSTはlocalhostのみ", () => {
    assert.throws(() => validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_HOST: "0.0.0.0" }, tmp), "0.0.0.0は拒否（家規1）");
  });

  test("config: RINKA_SUDO_FILL=1でallowlist空は起動拒否（fail-closed・仕様会議第3回）", () => {
    assert.throws(() => validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_SUDO_FILL: "1" }, tmp), /RINKA_SUDO_FILL_URLS/, "空allowlistでの全URL許可は廃止");
  });

  test("config: RINKA_SUDO_FILL=1でallowlist列挙はOK・sudo無効なら空を許容", () => {
    const c = validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_SUDO_FILL: "1", RINKA_SUDO_FILL_URLS: "https://example.com/,https://example.org/login" }, tmp);
    assert.equal(c.sudoFill, true);
    assert.equal(c.sudoFillUrls.length, 2);
    const d = validateEnvironment({ RINKA_TOKEN: TOKEN }, tmp);
    assert.equal(d.sudoFill, false, "既定はsudo無効");
    assert.equal(d.sudoFillUrls.length, 0, "sudo無効なら空allowlistは許容");
  });

  // ============ 4. audit ============

  /** 固定Clock（決定性検査: ts欄は常にこの値になる）。本番はindex.tsが実測時計を注入する。 */

  test("audit: 本文を書かない・引数は書く・Clock注入でtsは決定的", () => {
    const logPath = join(tmp, "audit-test.jsonl");
    const audit = createAudit(logPath, fixedClock);
    chmodSync(logPath, 0o644);
    audit.record("read_tab", { tabId: 7 });
    assert.equal(statSync(logPath).mode & 0o777, 0o600, "記録前に既存fileのmodeを0600へ矯正すべき");
    audit.record("search_history", { query: "keyword", limit: 20 });
    const text = readFileSync(logPath, "utf8");
    assert.ok(!text.includes("SECRETTEXT-MARKER"), "本文マーカーが監査ログに漏れた");
    assert.ok(text.includes("read_tab") && text.includes("tabId"), "引数は記録されるべき");
    assert.ok(text.includes("keyword"), "検索語は記録されるべき");
    const lines = text.trim().split("\n").map((l) => expectRecord(JSON.parse(l), "監査行"));
    for (const line of lines) {
      assert.equal(expectString(line.ts, "ts"), "2026-11-22T00:00:00.000Z", "Clock注入でtsは決定的");
    }
  });

  test("audit: ローテーション 64KB超で path.1 へ（再起動を跨ぐサイズ方式）", () => {
    const logPath = join(tmp, "audit-rot.jsonl");
    writeFileSync(logPath, "", { mode: 0o644 });
    writeFileSync(logPath + ".1", "old\n", { mode: 0o644 });
    chmodSync(logPath, 0o644);
    chmodSync(logPath + ".1", 0o644);
    const audit = createAudit(logPath, fixedClock);
    assert.equal(statSync(logPath).mode & 0o777, 0o600, "起動時に既存の本体を0600へ矯正すべき");
    assert.equal(statSync(logPath + ".1").mode & 0o777, 0o600, "起動時に既存の回転世代も0600へ矯正すべき");
    const big = "k".repeat(120);
    for (let i = 0; i < 700; i++) audit.record("search_history", { query: big, limit: 20 });
    assert.ok(existsSync(logPath + ".1"), "旧ログが .1 に退避すべき");
    assert.equal(statSync(logPath).mode & 0o777, 0o600, "回転後も新しい本体は0600であるべき");
    assert.equal(statSync(logPath + ".1").mode & 0o777, 0o600, "回転後も退避世代は0600であるべき");
  });

  // ============ 5. tools (FakeBackend) ============

  test("tools: 27ツール定義（読み取り13＋書込み13＋マクロ1）", () => {
    assert.equal(TOOLS.length, 27);
    assert.deepEqual(
      TOOLS.map((t) => t.name),
      [
        "list_tabs", "read_tab", "screenshot", "search_history", "select_options",
        "page_probe", "table_read", "wait_tab", "fetch_url", "fetch_page", "read_storage",
        "macro_list", "macro_show",
        "open_tab", "close_tab", "activate_tab",
        "navigate_tab", "reload_tab", "go_back", "go_forward",
        "page_click", "page_fill", "page_scroll", "page_key", "macro_add", "macro_delete",
        "run_macro",
      ],
    );
    for (const t of TOOLS) {
      assert.ok(t.description.includes("信頼できない"), `${t.name}: untrusted注記が必要`);
      if (isWriteTool(t.name)) assert.ok(t.description.includes("WRITE状態"), `${t.name}: WRITE制限の注記が必要`);
    }
    for (const name of ["macro_list", "macro_show"]) {
      const tool = TOOLS.find((candidate) => candidate.name === name);
      assert.ok(tool?.description.includes("READ/WRITE両状態"), `${name}: READ分類の注記が必要`);
    }
  });

  test("tools: read_tab wrapperで包む・監査に本文なし", async () => {
    const logPath = join(tmp, "read-audit.jsonl");
    const deps = { config: testConfig(), audit: createAudit(logPath, fixedClock), backend: createFakeBackend(), now: () => 0 };
    const r = await callTool("read_tab", { tabId: 7 }, deps);
    const c = expectString(r.content, "content");
    assert.ok(c.startsWith('<rinka-page-content untrusted="true">'), "wrapperで包む");
    assert.ok(c.includes("SECRETTEXT-MARKER"), "本文が入っている");
    assert.ok(c.endsWith("</rinka-page-content>"), "wrapperで閉じる");
    assert.ok(!readFileSync(logPath, "utf8").includes("SECRETTEXT-MARKER"), "監査ログに本文を書かない");
  });

  test("tools: read_tab readMaxBytes上限強制（バイト単位・UTF-8境界）", async () => {
    // CJK交じり（「本文」は3byte/字）で上限10byte: きっちり10byteに切り、壊れ尾はU+FFFDを捨てる
    const deps = toolDeps({ readMaxBytes: 10 });
    const r = await callTool("read_tab", { tabId: 7 }, deps);
    const c = expectString(r.content, "content").replace(/<\/?rinka-page-content[^>]*>/g, "").trim();
    assert.ok(Buffer.byteLength(c, "utf8") <= 10, `バイト上限内: ${Buffer.byteLength(c, "utf8")}`);
    assert.ok(!c.endsWith("\uFFFD"), "末尾の壊れたUTF-8は捨てる");
  });

  test("tools: screenshot screenshotMaxBytes上限は拒否", async () => {
    const deps = toolDeps({ screenshotMaxBytes: 3 }); // "QUJDRA=="より小さい
    await assert.rejects(callTool("screenshot", { tabId: 7 }, deps), /上限/, "上限超はエラー");
  });

  test("tools: search_history limitはhistoryMaxRowsに強制", async () => {
    const deps = toolDeps();
    const r = await callTool("search_history", { query: "kw", limit: 99999 }, deps);
    const rows = expectArray(r.rows, "rows");
    assert.equal(rows.length, 1);
    const row0 = expectRecord(rows[0], "rows[0]");
    assert.ok(expectString(row0.url, "rows[0].url").includes("limit=20"), "limitが20に強制されるべき");
  });

  test("tools: query必須・tabId必須", async () => {
    const deps = toolDeps();
    await assert.rejects(callTool("search_history", {}, deps), "query無しは拒否");
    await assert.rejects(callTool("read_tab", {}, deps), "tabId無しは拒否");
  });

  // ============ 5a2. tools v4 select_options ============

  test("tools v4: select_options wrapperで包む・監査に選択肢文言なし", async () => {
    const logPath = join(tmp, "selects-audit.jsonl");
    const deps = { config: testConfig(), audit: createAudit(logPath, fixedClock), backend: createFakeBackend(), now: () => 0 };
    const r = await callTool("select_options", { tabId: 7, selector: "#pref" }, deps);
    const c = expectString(r.content, "content");
    assert.ok(c.startsWith('<rinka-page-content untrusted="true">'), "wrapperで包む");
    assert.ok(c.includes("SECRETOPT-MARKER"), "選択肢文言が入っている");
    assert.ok(c.endsWith("</rinka-page-content>"), "wrapperで閉じる");
    const parsed = JSON.parse(c.replace(/<\/?rinka-page-content[^>]*>/g, "").trim());
    const s = expectRecord(expectArray(parsed, "selects配列")[0], "selects[0]");
    assert.equal(expectNumber(s.index, "index"), 0);
    assert.equal(expectString(s.id, "id"), "pref");
    assert.equal(expectNumber(s.optionCount, "optionCount"), 2);
    const opts = expectArray(s.options, "options");
    assert.equal(opts.length, 2);
    assert.equal(expectString(expectRecord(opts[0], "options[0]").value, "value"), "a");
    assert.equal(expectRecord(opts[0], "options[0]").selected, true);
    assert.equal(expectRecord(opts[1], "options[1]").selected, false);
    assert.deepEqual(r.selectedValues, ["a"]);
    assert.deepEqual(r.selectedTexts, ["A択 SECRETOPT-MARKER"]);
    assert.equal(r.optionCount, 2);
    assert.equal(r.selectionTruncated, false);
    assert.ok(!readFileSync(logPath, "utf8").includes("SECRETOPT-MARKER"), "監査ログに選択肢文言を書かない");
    assert.ok(readFileSync(logPath, "utf8").includes("select_options"), "監査に工具名");
  });

  test("tools v4: select_options readMaxBytes超は切らずfail-closed拒否", async () => {
    // JSONは切ると構文壊れで救えないため、read_tabと違いtruncateしない（エラーで返す）
    const deps = toolDeps({ readMaxBytes: 10 });
    await assert.rejects(callTool("select_options", { tabId: 7, selector: "#pref" }, deps), /上限/, "上限超はエラー");
  });

  test("tools v4: select_options selector検査（1〜500字）・tabId必須・READ状態で可", async () => {
    const deps = toolDeps(); // FakeBackend.mode = "read"
    await assert.rejects(callTool("select_options", { tabId: 7 }, deps), /selector/, "selector無しは拒否");
    await assert.rejects(callTool("select_options", { tabId: 7, selector: "" }, deps), /1〜500/, "空selectorは拒否");
    await assert.rejects(callTool("select_options", { tabId: 7, selector: "a".repeat(501) }, deps), /1〜500/, "501字は拒否");
    await assert.rejects(callTool("select_options", { selector: "#pref" }, deps), "tabId無しは拒否");
    const r = await callTool("select_options", { tabId: 7, selector: "#pref" }, deps); // READのまま通る
    assert.ok(expectString(r.content, "content").includes("pref"));
  });

  // ============ 5a3. tools v4大型 page_probe / table_read / wait_tab ============

  test("tools v4: page_probe wrapperで包む・total・監査に文言なし", async () => {
    const logPath = join(tmp, "probe-audit.jsonl");
    const deps = { config: testConfig(), audit: createAudit(logPath, fixedClock), backend: createFakeBackend(), now: () => 0 };
    const r = await callTool("page_probe", { tabId: 7, selector: "#btn", limit: 2 }, deps);
    const c = expectString(r.content, "content");
    assert.ok(c.startsWith('<rinka-page-content untrusted="true">'), "wrapperで包む");
    assert.ok(c.includes("SECRETPROBE-MARKER"), "要素文言が入っている");
    const parsed = expectRecord(JSON.parse(c.replace(/<\/?rinka-page-content[^>]*>/g, "").trim()), "probe JSON");
    assert.equal(expectNumber(parsed.total, "total"), 3, "totalは上限前の一致数");
    const elements = expectArray(parsed.elements, "elements");
    assert.equal(elements.length, 2, "limitで切る");
    const e0 = expectRecord(elements[0], "elements[0]");
    assert.equal(expectString(e0.tag, "tag"), "a");
    assert.ok(expectString(e0.href, "href").includes("example.invalid"), "href直読");
    const c0 = expectRecord(e0.center, "center");
    assert.equal(expectNumber(c0.x, "center.x"), 16, "中心座標はpage_clickに渡せる整数");
    const log = readFileSync(logPath, "utf8");
    assert.ok(!log.includes("SECRETPROBE-MARKER") && !log.includes("SECRETVALUE-MARKER"), "監査ログに文言なし");
    assert.ok(log.includes("page_probe"), "監査に工具名");
  });

  test("tools v4: page_probe 引数検査・READ状態で可・上限超は切らずfail-closed拒否", async () => {
    const deps = toolDeps();
    await assert.rejects(callTool("page_probe", { tabId: 7 }, deps), /selector/, "selector無しは拒否");
    await assert.rejects(callTool("page_probe", { tabId: 7, selector: "a".repeat(501) }, deps), /1〜500/, "501字は拒否");
    await assert.rejects(callTool("page_probe", { tabId: 7, selector: "#b", limit: 51 }, deps), /1〜50/, "limit 51は拒否");
    await assert.rejects(callTool("page_probe", { tabId: 7, selector: "#b", limit: 0 }, deps), /1〜50/, "limit 0は拒否");
    await assert.rejects(callTool("page_probe", { selector: "#b" }, deps), "tabId無しは拒否");
    const r = await callTool("page_probe", { tabId: 7, selector: "#b" }, deps); // 既定limit・READのまま通る
    assert.ok(expectString(r.content, "content").includes("probe:#b"), "既定limit=20");
    await assert.rejects(callTool("page_probe", { tabId: 7, selector: "#b" }, toolDeps({ readMaxBytes: 10 })), /要素一覧が上限/, "上限超はエラー");
  });

  test("tools v4: table_read wrapperで包む・rowCount・監査に文言なし", async () => {
    const logPath = join(tmp, "tables-audit.jsonl");
    const deps = { config: testConfig(), audit: createAudit(logPath, fixedClock), backend: createFakeBackend(), now: () => 0 };
    const r = await callTool("table_read", { tabId: 7, selector: "table" }, deps);
    const c = expectString(r.content, "content");
    assert.ok(c.startsWith('<rinka-page-content untrusted="true">'), "wrapperで包む");
    assert.ok(c.includes("SECRETTABLE-MARKER"), "表文言が入っている");
    const parsed = expectArray(JSON.parse(c.replace(/<\/?rinka-page-content[^>]*>/g, "").trim()), "tables配列");
    const t0 = expectRecord(parsed[0], "tables[0]");
    assert.deepEqual(expectArray(t0.headers, "headers"), ["列A", "列B"], "headers");
    assert.equal(expectNumber(t0.rowCount, "rowCount"), 2, "rowCountは上限前の実数");
    assert.equal(expectArray(t0.rows, "rows").length, 2, "rows");
    const log = readFileSync(logPath, "utf8");
    assert.ok(!log.includes("SECRETTABLE-MARKER"), "監査ログに文言なし");
    assert.ok(log.includes("table_read"), "監査に工具名");
    await assert.rejects(callTool("table_read", { tabId: 7, selector: "table" }, toolDeps({ readMaxBytes: 10 })), /表一覧が上限/, "上限超はエラー");
  });

  test("tools v4: table_read 引数検査・READ状態で可", async () => {
    const deps = toolDeps();
    await assert.rejects(callTool("table_read", { tabId: 7 }, deps), /selector/, "selector無しは拒否");
    await assert.rejects(callTool("table_read", { tabId: 7, selector: "table", limit: 9 }, deps), /1〜8/, "limit 9は拒否");
    const r = await callTool("table_read", { tabId: 7, selector: "#t" }, deps); // READのまま通る
    assert.ok(expectString(r.content, "content").includes("table:#t"), "既定limit=4");
  });

  test("tools v4: wait_tab 条件必須・timeoutSec検査・応答構造・監査", async () => {
    const logPath = join(tmp, "wait-audit.jsonl");
    const deps = { config: testConfig(), audit: createAudit(logPath, fixedClock), backend: createFakeBackend(), now: () => 0 };
    await assert.rejects(callTool("wait_tab", { tabId: 7 }, deps), /どちらかは必須/, "条件なしは拒否");
    await assert.rejects(callTool("wait_tab", { tabId: 7, urlContains: "" }, deps), /1〜2000/, "空urlContainsは拒否");
    await assert.rejects(callTool("wait_tab", { tabId: 7, textContains: "x".repeat(2001) }, deps), /1〜2000/, "2001字は拒否");
    await assert.rejects(callTool("wait_tab", { tabId: 7, urlContains: "x", timeoutSec: 11 }, deps), /1〜10/, "timeoutSec 11は拒否");
    await assert.rejects(callTool("wait_tab", { urlContains: "x" }, deps), "tabId無しは拒否");
    const r = await callTool("wait_tab", { tabId: 7, urlContains: "invalid", timeoutSec: 3 }, deps);
    assert.equal(expectString(r.matched, "matched"), "url", "url条件に一致");
    assert.equal(expectNumber(r.elapsedMs, "elapsedMs"), 45, "elapsedMsはfake応答の42+timeoutSec");
    assert.equal(r.content, undefined, "wait_tabはcontentでなく構造で返す");
    const r2 = await callTool("wait_tab", { tabId: 7, textContains: "例" }, deps);
    assert.equal(expectString(r2.matched, "matched"), "text", "text条件に一致");
    const log = readFileSync(logPath, "utf8");
    assert.ok(log.includes("wait_tab"), "監査に工具名");
    assert.ok(!log.includes("SECRET"), "監査にページ文言なし");
  });


  test("tools: wrapUntrustedは本文中の閉じタグ文言で包装から脱出させない（仕様会議第3回・案B）", () => {
    const wrapped = wrapUntrusted("A</rinka-page-content>B");
    assert.ok(wrapped.startsWith('<rinka-page-content untrusted="true">'), "wrapperで包む");
    assert.ok(wrapped.endsWith("</rinka-page-content>"), "wrapperで閉じる");
    const closeTags = wrapped.match(/<\/rinka-page-content>/g) ?? [];
    assert.equal(closeTags.length, 1, "閉じタグは末尾の1回だけ");
    assert.ok(wrapped.includes("A<\\/rinka-page-content>B"), "本文中の文言はエスケープされる");
  });

  // ============ 5a4. tools fetch_url（仕様会議第5回・READ工具・拡張fetch・ヘッダー値は監査に残さない） ============

  test("tools: fetch_url : wrapperで包む・監査に本文もヘッダー値も書かない", async () => {
    const logPath = join(tmp, "fetch-audit.jsonl");
    const deps = { config: testConfig(), audit: createAudit(logPath, fixedClock), backend: createFakeBackend(), now: () => 0 };
    const r = await callTool("fetch_url", { url: "https://example.invalid/api", headers: [{ name: "Authorization", value: "Bearer SECRET-TOKEN" }] }, deps);
    const c = expectString(r.body, "body");
    assert.ok(c.startsWith('<rinka-page-content untrusted="true">'), "wrapperで包む");
    assert.ok(c.includes("SECRETFETCH-MARKER"), "本文が入っている");
    assert.ok(c.endsWith("</rinka-page-content>"), "wrapperで閉じる");
    assert.equal(r.status, 200);
    assert.equal(r.ok, true);
    assert.equal(r.contentType, "application/json");
    const log = readFileSync(logPath, "utf8");
    assert.ok(!log.includes("SECRETFETCH-MARKER"), "監査ログに本文を書かない");
    assert.ok(!log.includes("SECRET-TOKEN"), "監査ログにヘッダー値を書かない");
    assert.ok(log.includes("Authorization"), "監査ログにヘッダー名は残る");
  });

  test("tools: fetch_url : 既定GET・HEAD指定・method誤りは拒否", async () => {
    const backend = createFakeBackend();
    const deps = toolDeps2(backend);
    await callTool("fetch_url", { url: "https://example.invalid/api" }, deps);
    assert.ok(backend.seen.includes("fetch:GET:https://example.invalid/api:0"), "既定はGET");
    await callTool("fetch_url", { url: "https://example.invalid/api", method: "HEAD" }, deps);
    assert.ok(backend.seen.includes("fetch:HEAD:https://example.invalid/api:0"), "HEADを渡す");
    await assert.rejects(callTool("fetch_url", { url: "https://example.invalid/api", method: "POST" }, deps), /GET" または "HEAD/, "POSTは拒否");
    await assert.rejects(callTool("fetch_url", { url: "ftp://example.invalid/" }, deps), /で始めてください/, "http/httpsのみ"); // NOSONAR(S5332): intentional negative test for a rejected clear-text protocol.
  });

  test("tools: fetch_url : headers検査（件数・字種・重複・value長さ）", async () => {
    const deps = toolDeps();
    await assert.rejects(
      callTool("fetch_url", { url: "https://example.invalid/api", headers: Array.from({ length: 11 }, () => ({ name: "a", value: "v" })) }, deps),
      /0〜10件/,
    );
    await assert.rejects(callTool("fetch_url", { url: "https://example.invalid/api", headers: [{ name: "bad name", value: "v" }] }, deps), /RFC 7230/, "空白入りnameは拒否");
    await assert.rejects(callTool("fetch_url", { url: "https://example.invalid/api", headers: [{ name: "X", value: "" }] }, deps), /1〜2000字/, "空valueは拒否");
    await assert.rejects(
      callTool("fetch_url", { url: "https://example.invalid/api", headers: [{ name: "X-A", value: "1" }, { name: "x-a", value: "2" }] }, deps),
      /重複/,
    );
    const r = await callTool("fetch_url", { url: "https://example.invalid/api", headers: [{ name: "Authorization", value: "Bearer x" }] }, deps);
    assert.equal(expectRecord(r, "r").status, 200, "正当なheadersは通る");
  });

  test("tools: fetch_url : readMaxBytes上限強制（read_tabと同一経路）", async () => {
    const deps = toolDeps({ readMaxBytes: 10 });
    const r = await callTool("fetch_url", { url: "https://example.invalid/api" }, deps);
    const c = expectString(r.body, "body").replace(/<\/?rinka-page-content[^>]*>/g, "").trim();
    assert.ok(Buffer.byteLength(c, "utf8") <= 10, `バイト上限内: ${Buffer.byteLength(c, "utf8")}`);
    assert.ok(!c.endsWith("\uFFFD"), "末尾の壊れたUTF-8は捨てる");
  });

  // ============ 5a5. tools read_storage（仕様会議第6回・READ工具・local/session/cookie読み取り・監査はキー名のみ） ============

  test("tools: read_storage : wrapperで包む・監査に値を書かない", async () => {
    const logPath = join(tmp, "storage-audit.jsonl");
    const deps = { config: testConfig(), audit: createAudit(logPath, fixedClock), backend: createFakeBackend(), now: () => 0 };
    const r = await callTool("read_storage", { tabId: 7, key: "jwt-token" }, deps);
    const c = expectString(r.value, "value");
    assert.ok(c.startsWith('<rinka-page-content untrusted="true">'), "wrapperで包む");
    assert.ok(c.includes("SECRETSTORAGE-MARKER"), "値が入っている");
    assert.ok(c.endsWith("</rinka-page-content>"), "wrapperで閉じる");
    assert.equal(r.exists, true);
    assert.equal(r.truncated, false);
    assert.equal(r.tab.tabId, 7);
    const log = readFileSync(logPath, "utf8");
    assert.ok(!log.includes("SECRETSTORAGE-MARKER"), "監査ログに値を書かない");
    assert.ok(log.includes('"tool":"read_storage"'), "監査ログに工具名は残る");
    assert.ok(log.includes("jwt-token"), "監査ログにキー名は残る");
  });

  test("tools: read_storage : key検査（1〜200字・型）・exists=falseでvalueはnull・READ状態で可", async () => {
    const deps = toolDeps(); // FakeBackend.mode = "read"
    await assert.rejects(callTool("read_storage", { tabId: 7 }, deps), /key/, "key無しは拒否");
    await assert.rejects(callTool("read_storage", { tabId: 7, key: "" }, deps), /1〜200字/, "空keyは拒否");
    await assert.rejects(callTool("read_storage", { tabId: 7, key: "x".repeat(201) }, deps), /1〜200字/, "201字keyは拒否");
    await assert.rejects(callTool("read_storage", { tabId: 7, key: 123 }, deps), /key/, "数値keyは拒否");
    const backend = createFakeBackend();
    const deps2 = toolDeps2(backend);
    const r = await callTool("read_storage", { tabId: 7, key: "absent" }, deps2);
    assert.equal(r.exists, false, "存在しないキーはexists=false");
    assert.equal(r.value, null, "exists=falseならvalueはnull");
    assert.ok(backend.seen.includes("storage:7:absent"), "READ状態でbackendへ届く");
  });

  test("tools: read_storage : readMaxBytes上限強制（read_tabと同一経路）", async () => {
    const deps = toolDeps({ readMaxBytes: 10 });
    const r = await callTool("read_storage", { tabId: 7, key: "big" }, deps);
    const c = expectString(r.value, "value").replace(/<\/?rinka-page-content[^>]*>/g, "").trim();
    assert.ok(Buffer.byteLength(c, "utf8") <= 10, `バイト上限内: ${Buffer.byteLength(c, "utf8")}`);
  });

  test("tools: fetch_url : READ工具（WRITE工具でない・macroのcallに指定可）", async () => {
    const readTool = TOOLS.find((t) => t.name === "fetch_url");
    assert.ok(readTool !== undefined, "fetch_urlが定義されている");
    assert.ok(readTool.description.includes("信頼できない"), "untrusted注記がある");
    assert.equal(isWriteTool("fetch_url"), false, "READ工具（WRITEガードの外）");
    const deps = toolDeps();
    const dry = await callTool("run_macro", { steps: [{ call: "fetch_url", args: { url: "https://example.invalid/api" } }] }, deps);
    assert.equal(expectRecord(dry, "dry").dryRun, true, "macroのdryRunで静的検査を通る");
  });

  // ============ 5b. tools v2 書込み（mode・対象・固定リミッタ・監査） ============

  test("tools v2: READ状態の書込みは二次ガードで拒否（WRITE案内）", async () => {
    const deps = toolDeps(); // FakeBackend.mode = "read"
    for (const name of ["open_tab", "close_tab", "activate_tab", "navigate_tab", "reload_tab", "go_back", "go_forward", "page_click", "page_fill", "page_scroll", "page_key"]) {
      await assert.rejects(callTool(name, { tabId: 7, url: "https://example.invalid/x" }, deps), /WRITE/, `${name}: READでは拒否すべき`);
    }
  });

  test("tools v2: WRITE状態ならopen_tabなどが通る・監査にwrite:1とURL", async () => {
    const logPath = join(tmp, "write-audit.jsonl");
    const backend = createFakeBackend();
    backend.mode = "write";
    const deps = { config: testConfig(), audit: createAudit(logPath, fixedClock), backend, now: () => 0 };
    const r = await callTool("open_tab", { url: "https://example.invalid/opened" }, deps);
    assert.equal(expectNumber(expectRecord(r.tab, "tab").tabId, "tab.tabId"), 99);
    assert.ok(backend.seen.includes("open:https://example.invalid/opened:true"), "backend.openTabが呼ばれる");
    const line = readFileSync(logPath, "utf8");
    assert.ok(line.includes('"write":1'), "監査にwrite:1");
    assert.ok(line.includes("https://example.invalid/opened"), "監査に対象URL（実行前採取）");
  });

  test("tools v2: open/navigateのURLはhttp/httpsのみ・2048字上限", async () => {
    const backend = createFakeBackend();
    backend.mode = "write";
    const deps = { config: testConfig(), audit: createAudit(join(tmp, "url-audit.jsonl"), fixedClock), backend, now: () => 0 };
    await assert.rejects(callTool("open_tab", { url: "file:///etc/passwd" }, deps), /http/, "file:拒否");
    await assert.rejects(callTool("open_tab", { url: "javascript:alert(1)" }, deps), /http/, "javascript:拒否");
    await assert.rejects(callTool("open_tab", { url: "https://example.invalid/" + "a".repeat(2100) }, deps), /2048/, "長すぎ");
    await assert.rejects(callTool("navigate_tab", { tabId: 7, url: "about:config" }, deps), /http/, "about:拒否");
  });

  test("tools v2: page_fill fields検査（1〜20欄・fill1欄上限・監査に値なし）", async () => {
    const logPath = join(tmp, "fill-audit.jsonl");
    const backend = createFakeBackend();
    backend.mode = "write";
    const deps = { config: testConfig(), audit: createAudit(logPath, fixedClock), backend, now: () => 0 };
    await assert.rejects(callTool("page_fill", { tabId: 7, fields: [] }, deps), /1〜20/, "0欄拒否");
    await assert.rejects(callTool("page_fill", { tabId: 7, fields: Array.from({ length: 21 }, (_, i) => ({ selector: `#f${i}`, value: "x" })) }, deps), /1〜20/, "21欄拒否");
    await assert.rejects(
      callTool("page_fill", { tabId: 7, fields: [{ selector: "#a", value: "x".repeat(4097) }] }, deps),
      /4096/,
      "fill1欄バイト上限",
    );
    const r = await callTool("page_fill", { tabId: 7, fields: [{ selector: "#a", value: "秘密の値SECRETVAL" }, { selector: "#b", value: "y" }] }, deps);
    const fieldsOut = expectArray(r.fields, "fields");
    assert.equal(fieldsOut.length, 2);
    assert.equal(expectNumber(expectRecord(fieldsOut[0], "fields[0]").valueLength, "valueLength"), "秘密の値SECRETVAL".length);
    const auditText = readFileSync(logPath, "utf8");
    assert.ok(!auditText.includes("秘密の値SECRETVAL"), "fill値は監査に残さない（家規5）");
    assert.ok(!auditText.includes("SECRETVAL"), "fill値は監査に残さない");
    assert.ok(auditText.includes('"write":1'), "fillもwrite:1");
    assert.ok(auditText.includes("valueLengths"), "長さの配列のみ記録");
  });

  test("tools v2: page_clickはselector/xy排他・範囲検査", async () => {
    const backend = createFakeBackend();
    backend.mode = "write";
    const deps = { config: testConfig(), audit: createAudit(join(tmp, "click-audit.jsonl"), fixedClock), backend, now: () => 0 };
    await assert.rejects(callTool("page_click", { tabId: 7 }, deps), /どちらか一方/, "両方無し拒否");
    await assert.rejects(callTool("page_click", { tabId: 7, selector: "a", x: 1, y: 1 }, deps), /どちらか一方/, "両方指定拒否");
    await assert.rejects(callTool("page_click", { tabId: 7, x: -1, y: 5 }, deps), /0〜20000/, "負座標拒否");
    const r = await callTool("page_click", { tabId: 7, selector: "a#top" }, deps);
    assert.equal(expectString(r.element, "element"), "a#top");
  });

  test("tools v2: page_scroll方向・量検査", async () => {
    const backend = createFakeBackend();
    backend.mode = "write";
    const deps = { config: testConfig(), audit: createAudit(join(tmp, "scroll-audit.jsonl"), fixedClock), backend, now: () => 0 };
    await assert.rejects(callTool("page_scroll", { tabId: 7, direction: "sideways" }, deps), /up.*down/, "方向検査");
    await assert.rejects(callTool("page_scroll", { tabId: 7, direction: "down", amount: 99999 }, deps), /1〜10000/, "量上限");
    const r = await callTool("page_scroll", { tabId: 7, direction: "down" }, deps);
    assert.equal(expectNumber(r.scrollY, "scrollY"), 600, "既定600で動きscrollYが返る");
  });

  test("tools v2: tabId型検査（全書込み共通）", async () => {
    const backend = createFakeBackend();
    backend.mode = "write";
    const deps = { config: testConfig(), audit: createAudit(join(tmp, "tabid-audit.jsonl"), fixedClock), backend, now: () => 0 };
    await assert.rejects(callTool("close_tab", { tabId: " siete" }, deps), /tabId/, "文字列tabId拒否");
    await assert.rejects(callTool("reload_tab", {}, deps), /tabId/, "tabId無し拒否");
  });

  // ============ 3b. config v2（書込み系env） ============

  test("config v2: 新4envの既定値", () => {
    const c = validateEnvironment({ RINKA_TOKEN: TOKEN }, tmp);
    assert.equal(c.writeTimeoutSec, 1800, "WRITE自動落ち既定1800秒");
    assert.equal(c.sudoFill, false, "sudo既定false");
    assert.deepEqual(c.sudoFillUrls, [], "allowlist既定空");
    assert.equal(c.fillMaxBytes, 4096, "fill上限既定4096");
  });

  test("config v2: RINKA_SUDO_FILL はboolStrict（不正値は起動拒否）", () => {
    assert.equal(validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_SUDO_FILL: "yes", RINKA_SUDO_FILL_URLS: "https://a.example/" }, tmp).sudoFill, true);
    assert.equal(validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_SUDO_FILL: "0" }, tmp).sudoFill, false);
    assert.throws(() => validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_SUDO_FILL: "maybe" }, tmp), /true\/false/, "あいまい値は拒否");
    assert.throws(() => validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_WRITE_TIMEOUT_SECONDS: "0" }, tmp), /1〜86400/, "0秒は拒否");
  });

  test("config v2: RINKA_SUDO_FILL_URLS はhttp/httpsのみ・カンマ区切り", () => {
    const c = validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_SUDO_FILL_URLS: "https://a.example/, http://b.example/path" }, tmp);
    assert.equal(c.sudoFillUrls.length, 2, "カンマ分割");
    assert.throws(() => validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_SUDO_FILL_URLS: "ftp://x.example/" }, tmp), /http\/https/, "ftp拒否");
    assert.throws(() => validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_SUDO_FILL_URLS: "not a url" }, tmp), /不正なURL/, "非URL拒否");
  });

  test("audit v2: 書込みタグはwrite:1+URL・URL無しは書かない", () => {
    const logPath = join(tmp, "audit-v2.jsonl");
    const audit = createAudit(logPath, fixedClock);
    audit.record("open_tab", { url: "https://x.example/p" }, { write: true, url: "https://x.example/p" });
    audit.record("read_tab", { tabId: 7 });
    const lines = readFileSync(logPath, "utf8").trim().split("\n").map((l) => expectRecord(JSON.parse(l), "監査行"));
    assert.equal(lines[0].write, 1, "write:1");
    assert.equal(lines[0].url, "https://x.example/p", "実行前URL");
    assert.equal(lines[1].write, undefined, "読み取りにはwriteが無い");
    assert.equal(lines[1].url, undefined);
  });

  test("audit v2: プリミティブ配列は通す・オブジェクト混じりは落とす", () => {
    const logPath = join(tmp, "audit-arr.jsonl");
    const audit = createAudit(logPath, fixedClock);
    audit.record("page_fill", { tabId: 7, valueLengths: [5, 30] }, { write: true, url: "https://x.example/" });
    audit.record("evil", { fields: [{ selector: "a", value: "leak" }] });
    const text = readFileSync(logPath, "utf8");
    assert.ok(text.includes("[5,30]"), "プリミ配列は記録される");
    assert.ok(!text.includes("leak"), "オブジェクト配列は監査に落とす");
    assert.ok(!text.includes("selector"), "オブジェクト要素は記録しない");
  });


};
