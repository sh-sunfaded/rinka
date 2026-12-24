/**
 * rinka test/legacy-macro-tests.ts: 既存110件の分割登録module。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createNativeReader, encodeNativeFrame } from "../native-host/src/native.ts";
import { validateEnvironment } from "../native-host/src/config.ts";
import { createAudit } from "../native-host/src/audit.ts";
import { callTool } from "../native-host/src/tools.ts";
import { SERVER_INFO, SUPPORTED_PROTOCOL } from "../native-host/src/mcp.ts";
import { buildXpi, readCentralDirectory, verifyStored } from "../tools/build-xpi.ts";
import { ROOT, tmp, TOKEN, fail, expectString, expectNumber, expectRecord, expectArray, testConfig, createFakeBackend, fixedClock, macroDeps } from "./helpers/legacy-context.ts";

export const registerLegacyMacroTests = (): void => {
  // ============ 8. E2E: host spawn + アドオン役 ============

  /** E2Eでアドオン役を演じる: req 1通に応答を返す（cmdに応じた固定応答・未実装はエラー）。 */
  const writeE2eResp = (write: (b: Buffer) => void, req: Record<string, unknown>, tab42: Record<string, unknown>): void => {
    const id = req.id;
    if (req.cmd === "tabs/list") {
      write(encodeNativeFrame(JSON.stringify({ t: "resp", id, ok: true, result: { tabs: [tab42] } })));
    } else if (req.cmd === "tabs/capture") {
      write(encodeNativeFrame(JSON.stringify({ t: "resp", id, ok: true, result: { tab: tab42, base64: "QUJDRUZH" } })));
    } else if (req.cmd === "tabs/open") {
      write(encodeNativeFrame(JSON.stringify({ t: "resp", id, ok: true, result: { tab: { tabId: 55, url: "https://example.invalid/opened", title: "開いた", active: true } } })));
    } else {
      write(encodeNativeFrame(JSON.stringify({ t: "resp", id, ok: false, error: `E2E未実装cmd: ${req.cmd}` })));
    }
  };


  test("E2E: ready→cfg→401→initialize→list_tabs→screenshot単一resp→WRITE往復→exit 0", { timeout: 30000 }, async () => {
    const e2eAudit = join(tmp, "e2e-audit.jsonl");
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "native-host/src/index.ts")], {
      cwd: ROOT,
      env: { ...process.env, RINKA_TOKEN: TOKEN, RINKA_PORT: "0", RINKA_AUDIT_PATH: e2eAudit },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });

    const reader = createNativeReader();
    const frames: Record<string, unknown>[] = [];
    let readyPort = 0;
    let cfgSeen = 0;
    const tab42 = { tabId: 42, url: "https://example.invalid/e2e", title: "E2E", active: true };
    child.stdout.on("data", (d: Buffer) => {
      for (const f of reader.push(d)) {
        const obj = expectRecord(JSON.parse(f), "E2E frame");
        frames.push(obj);
        if (obj.t === "req") {
          writeE2eResp((b) => child.stdin.write(b), obj, tab42);
        }
        if (obj.t === "ready" && typeof obj.port === "number") readyPort = obj.port;
        // v2: ready直後に {t:"cfg", writeTimeoutSec} が来る（index.ts）
        if (obj.t === "cfg" && typeof obj.writeTimeoutSec === "number") cfgSeen = obj.writeTimeoutSec;
      }
    });

    // ready待ち（Date.now不使用: 25ms刻み×200回=最大5秒の回数上限ループ）
    for (let i = 0; i < 200 && readyPort === 0; i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(readyPort > 0, `readyが来ない: ${stderr}`);

    const e2eBase = `http://127.0.0.1:${readyPort}/mcp`;
    const e2eH = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };

    // 401: Bearer無し
    assert.equal((await fetch(e2eBase, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);

    // initialize（セッションレス）
    const i = await fetch(e2eBase, { method: "POST", headers: e2eH, body: `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"${SUPPORTED_PROTOCOL}"}}` });
    assert.equal(i.status, 200);

    // tools/call list_tabs → hostがreqをstdoutへ → アドオン役が応答
    const c = await fetch(e2eBase, { method: "POST", headers: e2eH, body: '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_tabs","arguments":{}}}' });
    assert.equal(c.status, 200);
    const cj = expectRecord(await c.json(), "list_tabs json");
    const sc = expectRecord(expectRecord(cj.result, "result").structuredContent, "structuredContent");
    const tabs = expectArray(sc.tabs, "tabs");
    const tab0 = expectRecord(tabs[0], "tabs[0]");
    assert.equal(expectNumber(tab0.tabId, "tabId"), 42);
    assert.equal(expectString(tab0.url, "url"), "https://example.invalid/e2e");

    // tools/call screenshot → resp1通で受ける
    const s = await fetch(e2eBase, { method: "POST", headers: e2eH, body: '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"screenshot","arguments":{"tabId":42}}}' });
    assert.equal(s.status, 200);
    const sj = expectRecord(await s.json(), "screenshot json");
    const ssc = expectRecord(expectRecord(sj.result, "result").structuredContent, "structuredContent");
    assert.equal(expectString(ssc.pngBase64, "pngBase64"), "QUJDRUZH");
    assert.equal(expectNumber(expectRecord(ssc.tab, "tab").tabId, "tabId"), 42);

    // v2: cfg フレーム（WRITE自動落ち秒数の通知）
    assert.ok(cfgSeen === 1800, "ready直後にcfg(writeTimeoutSec=1800)が来るはず");

    // v2: READ状態での open_tab → 二次modeガードでisError（addon reqは出ない）
    const w1 = await fetch(e2eBase, { method: "POST", headers: e2eH, body: '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"open_tab","arguments":{"url":"https://example.invalid/opened"}}}' });
    const w1j = expectRecord(expectRecord(await w1.json(), "READ拒否 json").result, "result");
    assert.equal(w1j.isError, true, "READでは書込み拒否");
    assert.ok(expectString(expectRecord(expectArray(w1j.content, "content")[0], "content[0]").text, "text").includes("WRITE"), "案内文言が乗る");

    // v2: アドオン役が {t:"mode", v:"write"} を通知 → WRITE状態
    child.stdin.write(encodeNativeFrame(JSON.stringify({ t: "mode", v: "write" })));

    // v2: WRITE状態での open_tab → hostがtabs/open reqをstdoutへ → 往復成功
    const w2 = await fetch(e2eBase, { method: "POST", headers: e2eH, body: '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"open_tab","arguments":{"url":"https://example.invalid/opened"}}}' });
    assert.equal(w2.status, 200);
    const w2j = expectRecord(expectRecord(await w2.json(), "WRITE json").result, "result");
    assert.equal(w2j.isError, false, "WRITEでは書込みが通る");
    const w2sc = expectRecord(w2j.structuredContent, "structuredContent");
    assert.equal(expectNumber(expectRecord(w2sc.tab, "tab").tabId, "tabId"), 55);
    assert.equal(expectString(expectRecord(w2sc.tab, "tab").url, "url"), "https://example.invalid/opened");

    // 監査ログ: ツール名とwriteタグはある・fill値相当の漏洩は無い
    const auditText = readFileSync(e2eAudit, "utf8");
    assert.ok(auditText.includes("list_tabs"), "監査にlist_tabsが残る");
    assert.ok(auditText.includes('"write":1'), "open_tab監査にwrite:1");

    // OFFトグル相当: stdinを閉じる → host終了
    const exitCode = await new Promise<number>((resolve) => {
      child.on("exit", (code) => resolve(code ?? -1));
      child.stdin.end();
    });
    assert.equal(exitCode, 0);

    // 応答が全部来たか（reqは3通: list_tabs / screenshot / open_tab（READ拒否はreq自体が出ない））
    const reqs = frames.filter((f) => f.t === "req");
    assert.equal(reqs.length, 3);
    assert.equal(reqs[2].cmd, "tabs/open", "WRITE時のみtabs/open reqが出る");
  });

  // ============ 9. xpi ビルド（依存ゼロの配布物 packager） ============

  test("xpi: build→central directory解釈→stored実byte一致（往復）", () => {
    const entries = [
      { name: "manifest.json", data: Buffer.from('{"a":1}', "utf8") },
      { name: "icons/icon.svg", data: Buffer.from("<svg/>", "utf8") },
    ];
    const xpi = buildXpi(entries);
    verifyStored(xpi, entries); // 壊れていればthrow
    const records = readCentralDirectory(xpi);
    assert.equal(records.length, 2);
    assert.equal(records[0].name, "manifest.json");
    assert.equal(records[1].name, "icons/icon.svg");
    // 大きめのデータでCRC/サイズ検査も実質的に踏む
    const big = Buffer.alloc(5000, 7);
    const xpi2 = buildXpi([{ name: "big.bin", data: big }]);
    verifyStored(xpi2, [{ name: "big.bin", data: big }]);
  });

  test("xpi: 検体が壊れていればverifyStoredが弾く（fail-closed）", () => {
    const entries = [{ name: "a.txt", data: Buffer.from("hello", "utf8") }];
    const xpi = buildXpi(entries);
    const broken = Buffer.from(xpi); // 複製してデータ部1byteを壊す（dataStart は central directory から実測）
    const rec = readCentralDirectory(broken)[0];
    const dataStart = rec.offset + 30 + "a.txt".length; // local header 30byte + name（extra無しを検証側契約として壊す）
    broken[dataStart] ^= 0xff;
    assert.throws(() => verifyStored(broken, entries), /検証NG/, "壊れた格納データは検証で弾く");
  });

  test("SERVER_INFO は manifest と同じ識別子", () => {
    assert.equal(SERVER_INFO.name, "rinka");
  });

  // ============ 8. run_macro（v3・仕様会議第1回 2026-11-27採決） ============

  test("macro: dryRun既定trueは静的検査のみ（backend未触・受付監査1行・READでも可）", async () => {
    const deps = macroDeps("m-dry.jsonl"); // FakeBackend.mode = "read"（modeに依らない検査であることも見る）
    const r = await callTool("run_macro", { name: "nightly", steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "page_scroll", tab: "t1", args: { direction: "down", amount: 100 } },
    ] }, deps);
    assert.equal(r.dryRun, true, "dryRun既定true");
    assert.equal(r.ok, true);
    assert.equal(deps.backend.getMode(), "read", "READのまま");
    const steps = expectArray(r.steps, "steps");
    assert.equal(steps.length, 2);
    const lines = readFileSync(join(tmp, "m-dry.jsonl"), "utf8").trim().split("\n").map((l) => expectRecord(JSON.parse(l), "監査行"));
    assert.equal(lines.length, 1, "受付の1行のみ");
    assert.equal(lines[0].tool, "run_macro");
    assert.equal(expectRecord(lines[0].args, "run_macro監査args").name, "nightly");
    assert.equal(expectRecord(lines[0].args, "run_macro監査args").dryRun, 1);
  });

  test("macro: dryRun:falseはラベル解決して既存経路を往復（open→scroll→close→末尾list_tabs）", async () => {
    const backend = createFakeBackend();
    backend.mode = "write";
    const deps = macroDeps("m-run.jsonl", backend);
    const r = await callTool("run_macro", { dryRun: false, steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "page_scroll", tab: "t1", args: { direction: "down", amount: 100 } },
      { call: "close_tab", tab: "t1", args: {} },
    ] }, deps);
    assert.equal(r.ok, true);
    assert.deepEqual(backend.seen, ["open:https://example.invalid/:true", "scroll:99:down:100", "close:99"], "ラベルt1はopen応答のtabId=99へ解決");
    assert.ok(Array.isArray(expectRecord(r, "r").tabs), "末尾の自動list_tabs");
    const lines = readFileSync(join(tmp, "m-run.jsonl"), "utf8").trim().split("\n").map((l) => expectRecord(JSON.parse(l), "監査行"));
    assert.equal(lines.length, 5, "受付1行+ステップ3行+末尾list_tabs 1行");
    assert.equal(lines[0].tool, "run_macro");
    assert.equal(lines[1].tool, "open_tab");
    assert.equal(lines[1].write, 1, "ステップ監査は既存形式");
    assert.equal(lines[3].tool, "close_tab");
    assert.equal(lines[4].tool, "list_tabs");
    assert.equal(lines[4].write, undefined, "list_tabsは読み取り");
  });

  test("macro: select_optionsは読み取りstepとして可（tabラベル必須・C10のselect expect）", async () => {
    // 静的検査: tabラベルで参照・tabId直指定は拒否・select以外のexpect語彙は拒否
    const deps = macroDeps("m-sel.jsonl");
    await assert.rejects(callTool("run_macro", { steps: [
      { call: "select_options", tab: "t1", args: { selector: "#pref" } },
    ] }, deps), /未束縛/, "未束縛ラベルは拒否");
    await assert.rejects(callTool("run_macro", { steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "select_options", tab: "t1", args: { selector: "#pref" }, expect: { text: "x" } },
    ] }, deps), /語彙は urlContains/, "select_optionsのtext expectは拒否");
    // 実行: READ状態のまま読み取りstepとして通る（open_tabはWRITE必要なのでdryRunで検査のみ）
    const r = await callTool("run_macro", { dryRun: true, steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "select_options", tab: "t1", args: { selector: "#pref" }, expect: { selectedValues: ["a"], selectedTexts: ["A択 SECRETOPT-MARKER"], optionCount: 2 } },
    ] }, deps);
    assert.equal(expectRecord(r, "r").ok, true, "dryRun静的検査は通る");
  });

  test("macro: page_probe/table_read/wait_tab/read_storageは読み取りstepとして可（tabラベル必須・expectは不可）", async () => {
    const deps = macroDeps("m-v4.jsonl");
    await assert.rejects(callTool("run_macro", { steps: [
      { call: "page_probe", tab: "t1", args: { selector: "#b" } },
    ] }, deps), /未束縛/, "未束縛ラベルは拒否");
    await assert.rejects(callTool("run_macro", { steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "wait_tab", tab: "t1", args: { urlContains: "x" }, expect: { text: "x" } },
    ] }, deps), /read_tab（urlContains\/text）または page_fill/, "wait_tabのexpectは拒否");
    await assert.rejects(callTool("run_macro", { steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "page_probe", tab: "t1", args: { tabId: 7, selector: "#b" } },
    ] }, deps), /tabId は指定できません/, "tabId直指定は拒否");
    // 実行: READ状態のまま読み取りstepとして通る（open_tabはWRITE必要なのでdryRunで検査のみ）
    const r = await callTool("run_macro", { dryRun: true, steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "page_probe", tab: "t1", args: { selector: "#b", limit: 5 } },
      { call: "table_read", tab: "t1", args: { selector: "table", limit: 2 } },
      { call: "wait_tab", tab: "t1", args: { urlContains: "invalid" } },
      { call: "read_storage", tab: "t1", args: { key: "jwt-token" } },
    ] }, deps);
    assert.equal(expectRecord(r, "r").ok, true, "dryRun静的検査は通る");
    // read_storageのtabId直指定も他のタブ系と同型に拒否
    await assert.rejects(callTool("run_macro", { steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "read_storage", tab: "t1", args: { tabId: 7, key: "jwt-token" } },
    ] }, deps), /tabId は指定できません/, "read_storageのtabId直指定は拒否");
  });

  test("macro: READ状態で書込みstepはそのstepの既存ガードで拒否・fail_fast停止", async () => {
    const deps = macroDeps("m-read.jsonl"); // mode: read
    const r = await callTool("run_macro", { dryRun: false, steps: [
      { call: "list_tabs", args: {} },
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "page_scroll", tab: "t1", args: { direction: "down" } },
    ] }, deps);
    assert.equal(r.ok, false);
    assert.equal(r.stoppedReason, "stepFailed");
    assert.equal(r.failedStep, 1);
    const steps = expectArray(r.steps, "steps");
    assert.equal(steps.length, 2, "fail_fastで以後のステップは走らない");
    assert.ok(expectString(expectRecord(steps[1], "steps[1]").error, "error").includes("WRITE"), "WRITE案内文言が伝わる");
  });

  test("macro: 静的検査の拒否系（上限・未知call・再帰・tabId直指定・未束縛・close済み・各ステップ引数）", async () => {
    const deps = macroDeps("m-static.jsonl");
    const tooMany: unknown[] = [];
    for (let i = 0; i < 21; i += 1) tooMany.push({ call: "list_tabs", args: {} });
    await assert.rejects(callTool("run_macro", { steps: tooMany }, deps), /1〜20/, "21件は拒否");
    await assert.rejects(callTool("run_macro", { steps: [{ call: "page_evaluate", args: {} }] }, deps), /既存22工具のみ/, "未知callは拒否");
    await assert.rejects(callTool("run_macro", { steps: [{ call: "run_macro", args: { steps: [] } }] }, deps), /再帰/, "run_macro再帰は拒否");
    await assert.rejects(callTool("run_macro", { steps: [{ call: "read_tab", tab: "t1", args: {} }] }, deps), /未束縛/, "未束縛ラベルは拒否");
    await assert.rejects(callTool("run_macro", { steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "close_tab", tab: "t1", args: {} },
      { call: "read_tab", tab: "t1", args: {} },
    ] }, deps), /close済み/, "close済みラベルの参照は拒否");
    await assert.rejects(callTool("run_macro", { steps: [{ call: "open_tab", tab: "t1", args: { url: "https://example.invalid/", tabId: 7 } }] }, deps), /tabId は指定できません/, "tabId直指定は拒否");
    await assert.rejects(callTool("run_macro", { steps: [{ call: "open_tab", tab: "t1", args: { url: "ftp://x.example/" } }] }, deps), /http/, "各ステップ引数は既存規則で静的検査");
  });

  test("macro: 静的検査の拒否系・続き（0件・ラベル再利用・open_tab無ラベル・ラベル形式・dryRun/name引数）", async () => {
    const deps = macroDeps("m-static2.jsonl");
    await assert.rejects(callTool("run_macro", { steps: [] }, deps), /1〜20/, "0件は拒否");
    await assert.rejects(callTool("run_macro", { steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
    ] }, deps), /再利用不可/, "ラベル再利用は拒否");
    await assert.rejects(callTool("run_macro", { steps: [{ call: "open_tab", args: { url: "https://example.invalid/" } }] }, deps), /新規ラベル/, "open_tab無ラベルは拒否");
    await assert.rejects(callTool("run_macro", { steps: [{ call: "open_tab", tab: "1x", args: { url: "https://example.invalid/" } }] }, deps), /英字で始まる/, "ラベル形式は拒否");
    await assert.rejects(callTool("run_macro", { dryRun: "yes", steps: [{ call: "list_tabs", args: {} }] }, deps), /true\/false/, "dryRun非boolは拒否");
    await assert.rejects(callTool("run_macro", { name: "x".repeat(201), steps: [{ call: "list_tabs", args: {} }] }, deps), /1〜200字/, "name 201字は拒否");
  });

  test("macro: expectのキャリアと語彙は静的拒否", async () => {
    const deps = macroDeps("m-expect.jsonl");
    await assert.rejects(callTool("run_macro", { steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" }, expect: { text: "x" } },
    ] }, deps), /read_tab（urlContains\/text）または page_fill/, "書込みstepのexpectは拒否");
    await assert.rejects(callTool("run_macro", { steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "read_tab", tab: "t1", args: {}, expect: {} },
    ] }, deps), /いずれかを指定/, "空expectは拒否");
    await assert.rejects(callTool("run_macro", { steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "read_tab", tab: "t1", args: {}, expect: { bogus: "x" } },
    ] }, deps), /語彙は urlContains/, "語彙外は拒否");
    await assert.rejects(callTool("run_macro", { steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "page_fill", tab: "t1", args: { fields: [{ selector: "#q", value: "rinka" }] }, expect: { text: "x" } },
    ] }, deps), /語彙は urlContains/, "キャリアと語彙の組み合わせも静かに断つ");
  });

  test("macro: expectの照合（text/urlContains/valueLengths・不一致はfail_fast停止）", async () => {
    const backend = createFakeBackend();
    backend.mode = "write";
    const deps = macroDeps("m-expect-run.jsonl", backend);
    const good = await callTool("run_macro", { dryRun: false, steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/a" } },
      { call: "read_tab", tab: "t1", args: {}, expect: { text: "SECRETTEXT-MARKER", urlContains: "example.invalid" } },
      { call: "page_fill", tab: "t1", args: { fields: [{ selector: "#q", value: "rinka" }] }, expect: { valueLengths: [5] } },
    ] }, deps);
    assert.equal(good.ok, true, "3ステップともexpect充足");
    const bad = await callTool("run_macro", { dryRun: false, steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/a" } },
      { call: "read_tab", tab: "t1", args: {}, expect: { urlContains: "example.org" } },
      { call: "list_tabs", args: {} },
    ] }, deps);
    assert.equal(bad.ok, false);
    assert.equal(bad.stoppedReason, "expectUnmet");
    assert.equal(bad.failedStep, 1);
    assert.equal(expectArray(bad.steps, "steps").length, 2, "不一致stepで停止し末尾list_tabsも走らない");
  });

  test("macro: 予算超過は打ち切って部分レポート（RINKA_MACRO_BUDGET_SECONDS）", async () => {
    let clockCalls = 0;
    const now = (): number => {
      clockCalls += 1;
      return clockCalls <= 2 ? 0 : 999999; // startedAt=0、step1は予算内、step2で超過
    };
    const backend = createFakeBackend();
    backend.mode = "write";
    const deps = { config: testConfig({ macroBudgetSec: 1 }), audit: createAudit(join(tmp, "m-budget.jsonl"), fixedClock), backend, now };
    const r = await callTool("run_macro", { dryRun: false, steps: [
      { call: "list_tabs", args: {} },
      { call: "list_tabs", args: {} },
    ] }, deps);
    assert.equal(r.ok, false);
    assert.equal(r.stoppedReason, "budgetExceeded");
    assert.equal(r.failedStep, 1);
    assert.equal(expectArray(r.steps, "steps").length, 1, "step1のみ実行済みの部分レポート");
  });

  test("config v3: RINKA_MACRO_BUDGET_SECONDS 既定300・範囲検査", () => {
    assert.equal(validateEnvironment({ RINKA_TOKEN: TOKEN }, tmp).macroBudgetSec, 300, "既定300秒");
    assert.equal(validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_MACRO_BUDGET_SECONDS: "60" }, tmp).macroBudgetSec, 60);
    assert.throws(() => validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_MACRO_BUDGET_SECONDS: "0" }, tmp), /1〜86400/, "0秒は拒否");
    assert.throws(() => validateEnvironment({ RINKA_TOKEN: TOKEN, RINKA_MACRO_BUDGET_X: "1" }, tmp), /未知の環境変数/, "未知RINKA_*は従来通り拒否");
  });


};
