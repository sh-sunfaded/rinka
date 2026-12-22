/**
 * rinka — test/run-tests.ts 全量テスト（node:test + node:assert。ハーネス自作なし・依存ゼロ）。
 *
 * 実行: node --experimental-strip-types --no-warnings test/run-tests.ts
 * 成功失敗は終了コードに出る（失敗で非0）。ハングはper-testタイムアウトと
 * 実行側の `timeout` ラップで落とす（240秒を目安に）。
 * 構文規約: as断言不使用（expectString等・isRecord・isRpcOk で絞る）・class不使用（closure）
 * ・Date.now不使用（ループ回数で上限）・createAudit には固定Clockを注入（決定性）。
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { NATIVE_FRAME_MAX, createNativeReader, encodeNativeFrame } from "../native-host/src/native.ts";
import { BACKEND_CALL_TIMEOUT_MS, createAddonBackend } from "../native-host/src/backend.ts";
import { loadToken, validateEnvironment } from "../native-host/src/config.ts";
import { createAudit } from "../native-host/src/audit.ts";
import { TOOLS, callTool, wrapUntrusted, isWriteTool } from "../native-host/src/tools.ts";
import { isRpcOk, SERVER_INFO, SUPPORTED_PROTOCOL, handleRpcMessage } from "../native-host/src/mcp.ts";
import { startServer, tokenMatches } from "../native-host/src/http.ts";
import type { RunningServer } from "../native-host/src/http.ts";
import { buildXpi, buildExtensionXpi, readCentralDirectory, verifyStored } from "../tools/build-xpi.ts";
import { isRecord } from "../native-host/src/types.ts";
import type { Backend, BackendMode, FillField, HttpHeader, PageKey } from "../native-host/src/types.ts";
import type { ToolDeps } from "../native-host/src/tools.ts";
import { loadExtensionGlobal, loadHostFunction } from "./helpers/vm-loader.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "rinka-test-"));
const TOKEN = "x".repeat(40);

// ---- as断言の代替: 期待形で絞り込む小さなexpect族 ----

const fail = (what: string): Error => new Error(`テスト内部エラー: ${what}が期待形でない`);

const expectString = (v: unknown, what: string): string => {
  if (typeof v !== "string") throw fail(what);
  return v;
};

const expectNumber = (v: unknown, what: string): number => {
  if (typeof v !== "number") throw fail(what);
  return v;
};

const expectRecord = (v: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(v)) throw fail(what);
  return v;
};

const expectArray = (v: unknown, what: string): unknown[] => {
  if (!Array.isArray(v)) throw fail(what);
  return v;
};

const testConfig = (over: Partial<Config> = {}): Config => {
  return {
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    readMaxBytes: 65536,
    screenshotMaxBytes: 4194304,
    historyMaxRows: 20,
    auditPath: "/dev/null",
    macrosPath: join(tmp, "macros.json"),
    macroAdmin: false,
    writeTimeoutSec: 1800,
    sudoFill: false,
    sudoFillUrls: [],
    fillMaxBytes: 4096,
    macroBudgetSec: 300,
  sliceChars: 100000,
    macroMaxResponseBytes: null,
    ...over,
  };
};

// ---------------- FakeBackend（closure。class不使用） ----------------

const createFakeBackend = (): Backend & { mode: BackendMode; seen: string[] } => {
  const fake: Backend & { mode: BackendMode; seen: string[] } = {
    /** host側modeガードのテスト用。初期read・test内で write に切替可能。 */
    mode: "read",
    seen: [],
    getMode: (): BackendMode => fake.mode,
    // 既存110件はB2/C3/C4前の成功経路を回帰検査する。既定OFFの証明はfeature-tests側の空consentで行う。
    getCapabilities: () => ["personallyIdentifyingInfo", "authenticationInfo"],
    getStorageAreas: () => ["local", "session", "cookie"],
    listTabs: async () => ({ tabs: [{ tabId: 7, url: "https://example.invalid/a", title: "例A", active: true }] }),
    readTab: async (tabId: number) => ({ tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, text: "本文SECRETTEXT-MARKERだよ" }),
    screenshot: async (tabId: number) => ({ tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, base64: "QUJDRA==" }),
    searchHistory: async (query: string, limit: number) => [{ url: `https://example.invalid/?q=${query}&limit=${limit}`, title: "検索", visitCount: 3, lastVisit: "2026-11-20T00:00:00.000Z" }],
    selectOptions: async (tabId: number, selector: string) => ({
      tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true },
      selects: [{ index: 0, id: "pref", name: `sel:${selector}`, multiple: false, optionCount: 2, options: [
        { value: "a", text: "A択 SECRETOPT-MARKER", selected: true },
        { value: "b", text: "B択", selected: false },
      ] }],
    }),
    pageProbe: async (tabId: number, selector: string, limit: number) => ({
      tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true },
      total: 3,
      elements: [{ index: 0, tag: "a", id: `probe:${selector}`, classes: ["btn", "primary"], text: "要素SECRETPROBE-MARKER", href: "https://example.invalid/link", src: null, value: null, rect: { x: 1, y: 2, w: 30, h: 40 }, center: { x: 16, y: 22 }, visible: true }, { index: 1, tag: "input", id: "", classes: [], text: "", href: null, src: "https://example.invalid/probe-src.png", value: " SECRETVALUE-MARKER", rect: { x: 0, y: 0, w: 10, h: 10 }, center: { x: 5, y: 5 }, visible: true }].slice(0, limit >= 1 ? limit : 20),
    }),
    tableRead: async (tabId: number, selector: string, limit: number) => ({
      tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true },
      tables: [{ index: 0, id: `table:${selector}`, headers: ["列A", "列B"], rows: [["1", "2"], ["SECRETTABLE-MARKER", "4"]], rowCount: 2 }].slice(0, limit >= 1 ? limit : 4),
    }),
    waitTab: async (tabId: number, urlContains: string | null, textContains: string | null, timeoutSec: number) => ({
      tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true },
      matched: urlContains !== null ? "url" : textContains !== null ? "text" : null,
      elapsedMs: 42 + timeoutSec,
    }),
    fetchUrl: async (url: string, method: "GET" | "HEAD", headers: HttpHeader[]) => {
      fake.seen.push(`fetch:${method}:${url}:${headers.length}`);
      return { status: 200, ok: true, contentType: "application/json", body: "本文SECRETFETCH-MARKERだよ" };
    },
    fetchPage: async (tabId: number, url: string, method: "GET" | "HEAD") => {
      fake.seen.push(`page-fetch:${tabId}:${method}:${url}`);
      return {
        tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true },
        url,
        method,
        responseUrl: url,
        status: 200,
        ok: true,
        contentType: "text/plain",
        body: method === "HEAD" ? "" : "本文SECRETPAGEFETCH-MARKERだよ",
      };
    },
    readStorage: async (tabId: number, key: string, area: "local" | "session") => {
      fake.seen.push(`storage:${tabId}:${key}`);
      if (key === "absent") return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, value: null, exists: false, truncated: false };
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, value: `値SECRETSTORAGE-MARKER(${key})`, exists: true, truncated: false };
    },

    // ---- v2 書込み（modeフィールドでtest側が制御。mode="write"のときだけ呼ばれる想定） ----
    openTab: async (url: string, active: boolean) => {
      fake.seen.push(`open:${url}:${active}`);
      return { tab: { tabId: 99, url, title: "開いた", active } };
    },
    closeTab: async (tabId: number) => {
      fake.seen.push(`close:${tabId}`);
      return { tab: { tabId, url: "https://example.invalid/before", title: "閉じた", active: true } };
    },
    activateTab: async (tabId: number) => {
      fake.seen.push(`activate:${tabId}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true } };
    },
    navigateTab: async (tabId: number, url: string) => {
      fake.seen.push(`navigate:${tabId}:${url}`);
      return { tab: { tabId, url: "https://example.invalid/before", title: "前", active: true }, tabAfter: { tabId, url, title: "後", active: true }, navigation: "committed" };
    },
    reloadTab: async (tabId: number, bypassCache: boolean) => {
      fake.seen.push(`reload:${tabId}:${bypassCache}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, tabAfter: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, navigation: "unknown" };
    },
    goTab: async (tabId: number, dir: "back" | "forward") => {
      fake.seen.push(`go:${tabId}:${dir}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, tabAfter: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, navigation: "unknown" };
    },
    pageClick: async (tabId: number, target: { selector?: string; x?: number; y?: number }) => {
      const desc = target.selector !== undefined ? target.selector : `${target.x ?? "?"},${target.y ?? "?"}`;
      fake.seen.push(`click:${tabId}:${desc}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, tabAfter: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, navigation: "unknown", element: "a#top" };
    },
    pageFill: async (tabId: number, fields: FillField[], sudo: { fill: boolean; urls: string[] }) => {
      fake.seen.push(`fill:${tabId}:${fields.length}:${sudo.fill}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, tabAfter: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, navigation: "unknown", fields: fields.map((f) => ({ selector: f.selector, valueLength: f.value.length })) };
    },
    pageScroll: async (tabId: number, direction: "up" | "down", amount: number) => {
      fake.seen.push(`scroll:${tabId}:${direction}:${amount}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, tabAfter: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, navigation: "unknown", scrollY: 600 };
    },
    pageKey: async (tabId: number, key: PageKey, times: number) => {
      fake.seen.push(`key:${tabId}:${key}:${times}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, tabAfter: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, navigation: "unknown", key, times };
    },
  };
  return fake;
};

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
const fixedClock = (): string => "2026-11-22T00:00:00.000Z";

test("audit: 本文を書かない・引数は書く・Clock注入でtsは決定的", () => {
  const logPath = join(tmp, "audit-test.jsonl");
  const audit = createAudit(logPath, fixedClock);
  audit.record("read_tab", { tabId: 7 });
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
  const audit = createAudit(logPath, fixedClock);
  const big = "k".repeat(120);
  for (let i = 0; i < 700; i++) audit.record("search_history", { query: big, limit: 20 });
  assert.ok(existsSync(logPath + ".1"), "旧ログが .1 に退避すべき");
});

// ============ 5. tools (FakeBackend) ============

const toolDeps = (cfg: Partial<Config> = {}): ToolDeps => {
  return { config: testConfig(cfg), audit: createAudit(join(tmp, "tools-audit.jsonl"), fixedClock), backend: createFakeBackend(), now: () => 0 };
};
const toolDeps2 = (backend: Backend, cfg: Partial<Config> = {}): ToolDeps => {
  return { config: testConfig(cfg), audit: createAudit(join(tmp, "tools-audit.jsonl"), fixedClock), backend, now: () => 0 };
};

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

test("tools: fetch_url — wrapperで包む・監査に本文もヘッダー値も書かない", async () => {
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

test("tools: fetch_url — 既定GET・HEAD指定・method誤りは拒否", async () => {
  const backend = createFakeBackend();
  const deps = toolDeps2(backend);
  await callTool("fetch_url", { url: "https://example.invalid/api" }, deps);
  assert.ok(backend.seen.includes("fetch:GET:https://example.invalid/api:0"), "既定はGET");
  await callTool("fetch_url", { url: "https://example.invalid/api", method: "HEAD" }, deps);
  assert.ok(backend.seen.includes("fetch:HEAD:https://example.invalid/api:0"), "HEADを渡す");
  await assert.rejects(callTool("fetch_url", { url: "https://example.invalid/api", method: "POST" }, deps), /GET" または "HEAD/, "POSTは拒否");
  await assert.rejects(callTool("fetch_url", { url: "ftp://example.invalid/" }, deps), /で始めてください/, "http/httpsのみ"); // NOSONAR(S5332): intentional negative test for a rejected clear-text protocol.
});

test("tools: fetch_url — headers検査（件数・字種・重複・value長さ）", async () => {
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

test("tools: fetch_url — readMaxBytes上限強制（read_tabと同一経路）", async () => {
  const deps = toolDeps({ readMaxBytes: 10 });
  const r = await callTool("fetch_url", { url: "https://example.invalid/api" }, deps);
  const c = expectString(r.body, "body").replace(/<\/?rinka-page-content[^>]*>/g, "").trim();
  assert.ok(Buffer.byteLength(c, "utf8") <= 10, `バイト上限内: ${Buffer.byteLength(c, "utf8")}`);
  assert.ok(!c.endsWith("\uFFFD"), "末尾の壊れたUTF-8は捨てる");
});

// ============ 5a5. tools read_storage（仕様会議第6回・READ工具・local/session/cookie読み取り・監査はキー名のみ） ============

test("tools: read_storage — wrapperで包む・監査に値を書かない", async () => {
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

test("tools: read_storage — key検査（1〜200字・型）・exists=falseでvalueはnull・READ状態で可", async () => {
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

test("tools: read_storage — readMaxBytes上限強制（read_tabと同一経路）", async () => {
  const deps = toolDeps({ readMaxBytes: 10 });
  const r = await callTool("read_storage", { tabId: 7, key: "big" }, deps);
  const c = expectString(r.value, "value").replace(/<\/?rinka-page-content[^>]*>/g, "").trim();
  assert.ok(Buffer.byteLength(c, "utf8") <= 10, `バイト上限内: ${Buffer.byteLength(c, "utf8")}`);
});

test("tools: fetch_url — READ工具（WRITE工具でない・macroのcallに指定可）", async () => {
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

// ============ 6. mcp ============

const mcpDeps: ToolDeps = { config: testConfig(), audit: createAudit(join(tmp, "mcp-audit.jsonl"), fixedClock), backend: createFakeBackend(), now: () => 0 };

test("mcp: initialize protocolVersion一致", async () => {
  const r = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: SUPPORTED_PROTOCOL, capabilities: {}, clientInfo: {} } }, mcpDeps);
  assert.ok(isRpcOk(r), "応答がある");
  assert.ok(r !== null);
  assert.equal(expectString(r.result.protocolVersion, "protocolVersion"), SUPPORTED_PROTOCOL);
  const info = expectRecord(r.result.serverInfo, "serverInfo");
  assert.equal(expectString(info.name, "serverInfo.name"), "rinka");
});

test("mcp: ping / tools/list", async () => {
  const p = await handleRpcMessage({ jsonrpc: "2.0", id: 2, method: "ping" }, mcpDeps);
  assert.ok(isRpcOk(p));
  assert.ok(p !== null);
  assert.deepEqual(p.result, {});
  const l = await handleRpcMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" }, mcpDeps);
  assert.ok(isRpcOk(l));
  assert.ok(l !== null);
  assert.equal(expectArray(l.result.tools, "tools").length, 27);
});

test("mcp: 通知はnull（HTTP層が202）", async () => {
  const r = await handleRpcMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, mcpDeps);
  assert.equal(r, null);
});

test("mcp: 未知メソッド -32601 / 未知ツール -32602 / 無効JSONRPC -32600", async () => {
  const m = await handleRpcMessage({ jsonrpc: "2.0", id: 4, method: "no/such" }, mcpDeps);
  assert.ok(m !== null && "error" in m);
  assert.equal(m.error.code, -32601);
  const t = await handleRpcMessage({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "steal_passwords", arguments: {} } }, mcpDeps);
  assert.ok(t !== null && "error" in t);
  assert.equal(t.error.code, -32602);
  const i = await handleRpcMessage({ id: 6, method: "ping" }, mcpDeps);
  assert.ok(i !== null && "error" in i);
  assert.equal(i.error.code, -32600);
});

test("mcp: tools/call実行エラーはisError:true（プロトコルエラーにしない）", async () => {
  const boom = createFakeBackend();
  boom.readTab = async (): Promise<never> => {
    throw new Error("ブーム");
  };
  const deps = { config: testConfig(), audit: createAudit(join(tmp, "boom-audit.jsonl"), fixedClock), backend: boom, now: () => 0 };
  const r = await handleRpcMessage({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "read_tab", arguments: { tabId: 7 } } }, deps);
  assert.ok(isRpcOk(r));
  assert.ok(r !== null);
  assert.equal(r.result.isError, true);
  const content = expectArray(r.result.content, "content");
  assert.ok(expectString(expectRecord(content[0], "content[0]").text, "content[0].text").includes("ブーム"), "エラー文が乗る");
});

test("mcp: resources/prompts は未サポート（-32601・空stubは返さない）", async () => {
  const r1 = await handleRpcMessage({ jsonrpc: "2.0", id: 8, method: "resources/list" }, mcpDeps);
  assert.ok(r1 !== null && "error" in r1);
  assert.equal(r1.error.code, -32601);
  const r2 = await handleRpcMessage({ jsonrpc: "2.0", id: 9, method: "prompts/list" }, mcpDeps);
  assert.ok(r2 !== null && "error" in r2);
  assert.equal(r2.error.code, -32601);
});

// ============ 7. http 素（セッションレス） ============

const auditPathHttp = join(tmp, "http-audit.jsonl");
let srv: RunningServer | undefined;
let base = "";
const H = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
const PING = '{"jsonrpc":"2.0","id":1,"method":"ping"}';

before(async () => {
  srv = await startServer({ config: testConfig({ auditPath: auditPathHttp }), audit: createAudit(auditPathHttp, fixedClock), backend: createFakeBackend(), now: () => 0 });
  base = `http://127.0.0.1:${srv.port}/mcp`;
});

after(async () => {
  if (srv !== undefined) await srv.close();
  rmSync(tmp, { recursive: true, force: true });
});

test("http: tokenMatches 一致・不一致・欠落", () => {
  assert.equal(tokenMatches(TOKEN, TOKEN), true);
  assert.equal(tokenMatches("y".repeat(40), TOKEN), false);
  assert.equal(tokenMatches("xy", TOKEN), false);
  assert.equal(tokenMatches(undefined, TOKEN), false);
});

test("http: Bearer無し401 / GETは404", async () => {
  assert.equal((await fetch(base, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);
  assert.equal((await fetch(base, { method: "GET", headers: H })).status, 404);
});

test("http: Origin付きは403 / localhost Originは通す", async () => {
  assert.ok(srv !== undefined, "beforeで起動済み");
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://evil.example" }, body: PING })).status, 403);
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: `http://localhost:${srv.port}` }, body: PING })).status, 200);
});

test("http: Mistral系Origin（Vibe Work のConnectダイアログ）は通す / 類似偽Originは403", async () => {
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://chat.mistral.ai" }, body: PING })).status, 200);
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://vibe.mistral.ai" }, body: PING })).status, 200);
  // 偽装兄弟: サブドメイン・http・port付き・パス綴りは全て403
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://chat.mistral.ai.evil.example" }, body: PING })).status, 403);
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "http://chat.mistral.ai" }, body: PING })).status, 403); // NOSONAR(S5332): intentional negative test; the request stays on the loopback mock.
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://chat.mistral.ai:8443" }, body: PING })).status, 403);
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://evil.example/chat.mistral.ai" }, body: PING })).status, 403);
});

test("http: 壊JSONは400 -32700", async () => {
  const r = await fetch(base, { method: "POST", headers: H, body: "{oops" });
  assert.equal(r.status, 400);
  const j = expectRecord(await r.json(), "error json");
  assert.equal(expectNumber(expectRecord(j.error, "error").code, "error.code"), -32700);
});

test("http: initialize→tools/call往復→通知202（セッションレス）", async () => {
  const i = await fetch(base, { method: "POST", headers: H, body: `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"${SUPPORTED_PROTOCOL}"}}` });
  assert.equal(i.status, 200);
  assert.equal(i.headers.get("mcp-session-id"), null, "セッションは発行しない");

  const c = await fetch(base, { method: "POST", headers: H, body: '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_tabs","arguments":{}}}' });
  assert.equal(c.status, 200);
  const j = expectRecord(await c.json(), "list_tabs json");
  const sc = expectRecord(j.result, "result").structuredContent;
  const tabs = expectArray(expectRecord(sc, "structuredContent").tabs, "tabs");
  assert.equal(tabs.length, 1);
  assert.equal(expectNumber(expectRecord(tabs[0], "tabs[0]").tabId, "tabId"), 7);

  const n = await fetch(base, { method: "POST", headers: H, body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' });
  assert.equal(n.status, 202);
});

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

const macroDeps = (logName: string, backend: ReturnType<typeof createFakeBackend> = createFakeBackend(), now: () => number = () => 0): ToolDeps => {
  return { config: testConfig(), audit: createAudit(join(tmp, logName), fixedClock), backend, now };
};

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

// ============ 10. docs整合（README表記・バージョンずれの機械検査・仕様会議第3回P6） ============

test("docs: READMEのツール数表記は実装（TOOLS）と一致する", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  const write = TOOLS.filter((t) => isWriteTool(t.name)).length;
  const macro = 1;
  const read = TOOLS.length - write - macro;
  assert.ok(
    readme.includes(`## ツール${TOOLS.length}本（読み取り${read}＋書き込み${write}＋マクロ${macro}）`),
    "見出しの総数と内訳が実装と一致していること"
  );
});

test("docs: manifest・flake.nix・SERVER_INFOのバージョンは一致する", () => {
  const manifestRaw: unknown = JSON.parse(readFileSync(join(ROOT, "extension", "manifest.json"), "utf8"));
  const manifestVersion = isRecord(manifestRaw) ? expectString(manifestRaw.version, "manifest version") : "";
  const flake = readFileSync(join(ROOT, "flake.nix"), "utf8");
  const flakeMatch = flake.match(/version\s*=\s*"([^"]+)"/);
  const flakeVersion = flakeMatch === null ? "" : flakeMatch[1];
  assert.equal(flakeVersion, manifestVersion, "flake.nixがmanifestに揃っていること");
  assert.equal(SERVER_INFO.version, manifestVersion, "SERVER_INFOがmanifestに揃っていること");
});

test("docs: READMEのテスト数表記は本ファイルのtest件数と一致する", () => {
  const src = readFileSync(join(ROOT, "test", "run-tests.ts"), "utf8");
  const count = src.split("\n").filter((line) => line.trimStart().startsWith("test(")).length;
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  let stated = "";
  let searchFrom = 0;
  while (stated === "") {
    const markerAt = readme.indexOf("テスト", searchFrom);
    if (markerAt < 0) break;
    let numberStart = markerAt;
    while (numberStart > 0 && readme[numberStart - 1] >= "0" && readme[numberStart - 1] <= "9") {
      numberStart -= 1;
    }
    if (numberStart < markerAt) stated = readme.slice(numberStart, markerAt);
    searchFrom = markerAt + 1;
  }
  assert.equal(stated, String(count), "READMEの「Nテスト」表記がずれたら更新する");
  const loader = readFileSync(join(ROOT, "test", "helpers", "vm-loader.ts"), "utf8");
  assert.ok(!loader.includes("new Function"), "テストloaderにFunction constructorを残さない");
});

// ============ 11. guards.js（拡張側ガードの純関数・Node側テスト基盤・仕様会議第3回 P2/P3/会議決定2） ============

const guardsSrc = readFileSync(join(ROOT, "extension", "guards.js"), "utf8");

/** guards.js（classic script）をNodeで読み込んでrinkaGuards表を返す。純関数のみなので外部依存なし。 */
const loadGuards = (): Record<string, unknown> => {
  const raw = loadExtensionGlobal(ROOT, "guards.js", "rinkaGuards");
  if (!isRecord(raw)) throw fail("rinkaGuards");
  return raw;
};

/** unknownの関数欄を実呼び出し可能な形に絞る（as断言不使用規約）。 */
const expectFn = (v: unknown, what: string): ((...a: unknown[]) => unknown) => {
  if (typeof v !== "function") throw fail(what);
  return v;
};

const GUARDS = loadGuards();
const gMsg = expectFn(GUARDS.msg, "msg");
const gTabInfo = expectFn(GUARDS.tabInfo, "tabInfo");
const gRequireHttpUrl = expectFn(GUARDS.requireHttpUrl, "requireHttpUrl");
const gRequireHttpTab = expectFn(GUARDS.requireHttpTab, "requireHttpTab");
const gGuardWrite = expectFn(GUARDS.guardWrite, "guardWrite");
const gOriginOf = expectFn(GUARDS.originOf, "originOf");
const gRequireEntryOrigin = expectFn(GUARDS.requireEntryOrigin, "requireEntryOrigin");
const gSudoUrlAllowed = expectFn(GUARDS.sudoUrlAllowed, "sudoUrlAllowed");
const gFetchHeaders = expectFn(GUARDS.fetchHeaders, "fetchHeaders");
const gRequireFetchOrigin = expectFn(GUARDS.requireFetchOrigin, "requireFetchOrigin");

/** guardWrite/requireEntryOriginに渡すaddon状態（guards.js純関数は外部状態を触らないので引数で渡す）。 */
const gState = (mode: string, selfTabs: number[], entryId: number | null, entryOrigin: string | null): Record<string, unknown> => ({
  mode,
  selfTabs: new Set(selfTabs),
  entryActiveTabId: entryId,
  entryActiveTabOrigin: entryOrigin,
});

test("guards: API面（純関数群の一括公開・browser API不使用・importなし・決定的）", () => {
  for (const k of ["WRITE_CMDS", "WRITE_MODE_GUIDE", "TARGET_GUIDE", "ENTRY_ORIGIN_GUIDE", "FETCH_ORIGIN_GUIDE", "msg", "tabInfo", "requireHttpUrl", "requireHttpTab", "guardWrite", "originOf", "requireEntryOrigin", "sudoUrlAllowed", "fetchHeaders", "requireFetchOrigin", "requirePageKeyArgs", "requirePageFetchArgs"]) {
    assert.ok(k in GUARDS, `rinkaGuardsが ${k} を持つこと`);
  }
  const cmds: unknown = GUARDS.WRITE_CMDS;
  if (!(cmds instanceof Set)) throw fail("WRITE_CMDS");
  assert.equal(cmds.size, 11, "WRITE_CMDSは11 cmd");
  assert.ok(cmds.has("page/fill") && cmds.has("tabs/open") && cmds.has("page/key"));
  assert.ok(guardsSrc.includes("globalThis.rinkaGuards"), "globalThisへの一括公開がある");
  assert.ok(!guardsSrc.includes("browser."), "browser APIを触らない純関数のみ");
  assert.ok(!/^import /m.test(guardsSrc), "依存ゼロ（importしない）");
});

test("guards: guardWrite — modeガード（READではWRITE_CMDS全cmdがWRITE案内文言で拒否）", () => {
  const cmds: unknown = GUARDS.WRITE_CMDS;
  if (!(cmds instanceof Set)) throw fail("WRITE_CMDS");
  for (const cmd of cmds) {
    assert.throws(() => gGuardWrite(cmd, { tabId: 1 }, gState("read", [], 1, null)), /WRITE状態でのみ/, String(cmd));
  }
  const write = gState("write", [], null, null);
  assert.doesNotThrow(() => gGuardWrite("tabs/open", {}, write), "WRITE時のopenはtabId不要");
  assert.doesNotThrow(() => gGuardWrite("tabs/activate", { tabId: 99 }, write), "WRITE時のactivateはtabIdが対象外でも可");
});

test("guards: guardWrite — 対象ガード（tabId検査・自開タブと突入時タブは許可・対象外は拒否）", () => {
  const s = gState("write", [7, 8], 3, "https://bank.example");
  assert.throws(() => gGuardWrite("page/click", {}, s), /tabId は整数/);
  assert.throws(() => gGuardWrite("page/click", { tabId: 1.5 }, s), /tabId は整数/);
  assert.throws(() => gGuardWrite("page/click", { tabId: "3" }, s), /tabId は整数/);
  assert.throws(() => gGuardWrite("page/click", { tabId: 99 }, s), /対象タブは書込み許可集合の外/);
  assert.doesNotThrow(() => gGuardWrite("page/click", { tabId: 7 }, s), "自開タブは書込み可");
  assert.doesNotThrow(() => gGuardWrite("page/fill", { tabId: 3 }, s), "突入時タブは書込み可");
});

test("guards: requireHttpUrl — http/https通過・2048上限・それ以外は拒否", () => {
  assert.equal(gRequireHttpUrl("https://example.com/", undefined), "https://example.com/");
  assert.equal(gRequireHttpUrl("http://example.com", undefined), "http://example.com");
  assert.throws(() => gRequireHttpUrl("about:blank", undefined), /で始めてください/);
  assert.throws(() => gRequireHttpUrl("ftp://example.com/", undefined), /で始めてください/);
  assert.throws(() => gRequireHttpUrl("https://" + "a".repeat(2100), undefined), /2048字上限/);
  assert.throws(() => gRequireHttpUrl("", undefined), /空でない文字列/);
});

test("guards: requireHttpTab — about:blank案内・内部ページ固定拒否・http(s)通過", () => {
  assert.throws(() => gRequireHttpTab({ url: "about:blank" }), /まだページの読込が完了/);
  assert.throws(() => gRequireHttpTab({}, undefined), /まだページの読込が完了/);
  assert.throws(() => gRequireHttpTab({ url: "file:///etc/passwd" }), /内部ページへの書込みは固定拒否/);
  assert.throws(() => gRequireHttpTab({ url: "chrome://browser/content/browser.xhtml" }), /内部ページへの書込みは固定拒否/);
  assert.doesNotThrow(() => gRequireHttpTab({ url: "https://example.com/x" }));
});

test("guards: originOf — http(s)はorigin・それ以外はnull（opaque originは比較に使わない）", () => {
  assert.equal(gOriginOf("https://example.com/a?b=1#c", undefined), "https://example.com");
  assert.equal(gOriginOf("http://example.com:8080/x", undefined), "http://example.com:8080");
  assert.equal(gOriginOf("about:blank", undefined), null);
  assert.equal(gOriginOf("chrome://browser/content/browser.xhtml", undefined), null);
  assert.equal(gOriginOf("example.com", undefined), null);
  assert.equal(gOriginOf(undefined, undefined), null);
  assert.equal(gOriginOf(null, undefined), null);
});

test("guards: requireEntryOrigin — 突入時タブは突入時originに固定（会議決定2・fail-closed）", () => {
  const s = gState("write", [], 3, "https://bank.example");
  assert.doesNotThrow(() => gRequireEntryOrigin(9, "https://evil.example/", s), "突入時タブ以外（自開タブ等）は対象外");
  assert.doesNotThrow(() => gRequireEntryOrigin(3, "https://bank.example/transfer?id=7", s), "同一originなら経路が変わっても通過");
  assert.throws(() => gRequireEntryOrigin(3, "https://evil.example/", s), /別のサイト/, "origin不一致は拒否");
  assert.throws(
    () => gRequireEntryOrigin(3, "https://bank.example/", gState("write", [], 3, null)),
    /別のサイト/,
    "突入時origin未記録（http以外で突入）のままhttpに移ったら拒否・fail-closed"
  );
  assert.doesNotThrow(() => gRequireEntryOrigin(3, "about:blank", s), "現在が非http(s)はrequireHttpTab側の固定拒否に委ねる");
  assert.doesNotThrow(() => gRequireEntryOrigin(3, undefined, s), "URL不明も同様にrequireHttpTab側に委ねる（closeはrequireHttpTab無しで許可・内部ページのcloseは無害）");
});

test("guards: sudoUrlAllowed — 空allowlistは全拒否（fail-closed・host側の起動拒否と対）", () => {
  assert.equal(gSudoUrlAllowed("https://bank.example/", []), false);
  assert.equal(gSudoUrlAllowed("https://bank.example/", undefined), false);
  assert.equal(gSudoUrlAllowed("about:blank", undefined), false);
  assert.equal(gSudoUrlAllowed(undefined, ["https://a/"]), false);
});

test("guards: sudoUrlAllowed — 境界照合（origin完全一致＋パス境界・バイパス不成立）", () => {
  assert.equal(gSudoUrlAllowed("https://bank.example/login", ["https://bank.example/"]), true, "ルート許可はorigin全域");
  assert.equal(gSudoUrlAllowed("https://bank.example/login", ["https://bank.example/login"]), true);
  assert.equal(gSudoUrlAllowed("https://bank.example/login/sub", ["https://bank.example/login/"]), true, "パス境界: 末尾スラッシュ配下");
  assert.equal(gSudoUrlAllowed("https://bank.example.evil.com/", ["https://bank.example/"]), false, "origin完全一致でevil.com型バイパス不成立");
  assert.equal(gSudoUrlAllowed("https://bank.example/loginize", ["https://bank.example/login"]), false, "パス境界: loginizeはlogin配下でない");
  assert.equal(gSudoUrlAllowed("https://bank.example/", ["https://other.example/", "::::", "https://bank.example/"]), true, "無効URL混入はskipして継続");
  assert.equal(gSudoUrlAllowed("https://sub.bank.example/", ["https://bank.example/"]), false, "サブドメインはorigin不一致");
});

test("guards: msg/tabInfo — 整形と既定値", () => {
  assert.equal(gMsg(new Error("x"), undefined), "x");
  assert.equal(gMsg("str", undefined), "str");
  const info: unknown = gTabInfo({ id: 5, url: "https://a/" });
  if (!isRecord(info)) throw fail("tabInfo結果");
  assert.equal(info.tabId, 5);
  assert.equal(info.url, "https://a/");
  assert.equal(info.title, "", "title欠損は空文字既定");
});

test("guards: fetchHeaders — 件数・字種・重複・value検査（仕様会議第5回）", () => {
  assert.deepEqual(gFetchHeaders(undefined, undefined), [], "undefinedは空配列");
  assert.deepEqual(gFetchHeaders(null, undefined), [], "nullは空配列");
  assert.deepEqual(gFetchHeaders([{ name: "Authorization", value: "Bearer x" }], undefined), [{ name: "Authorization", value: "Bearer x" }], "正当ペアは通過");
  assert.throws(() => gFetchHeaders("x", undefined), /0〜10件/, "配列でない");
  assert.throws(() => gFetchHeaders(Array.from({ length: 11 }, () => ({ name: "a", value: "v" })), undefined), /0〜10件/, "11件は拒否");
  assert.throws(() => gFetchHeaders([{ name: "a b", value: "v" }], undefined), /RFC 7230/, "空白入りname");
  assert.throws(() => gFetchHeaders([{ name: "a", value: "" }], undefined), /1〜2000字/, "空value");
  assert.throws(() => gFetchHeaders([{ name: "a", value: "v" }, { name: "A", value: "w" }], undefined), /重複/, "大小文字違いの重複も拒否");
  assert.throws(() => gFetchHeaders([{ name: "a" }], undefined), /{name, value}/, "value欠落");
});

test("guards: requireFetchOrigin — 自開タブorigin限定（決定4・fail-closed）", () => {
  assert.doesNotThrow(() => gRequireFetchOrigin("https://api.example/v2/x", ["https://www.example", "https://api.example"], undefined), "一致originは通過");
  assert.throws(() => gRequireFetchOrigin("https://evil.example/", ["https://api.example"], undefined), /open_tab で開いて/, "origin不一致は拒否");
  assert.throws(() => gRequireFetchOrigin("https://api.example/", [], undefined), /rinkaがopen_tabで開いたタブがありません/, "自開タブ0は案内付き拒否");
  assert.throws(() => gRequireFetchOrigin("about:blank", ["https://api.example"], undefined), /で始めてください/, "非httpは拒否");
  assert.throws(() => gRequireFetchOrigin(null, [], undefined), /で始めてください/, "null urlは拒否");
});

test("guards: background.jsはrinkaGuards経由で使う（旧定義残存・in-page境界照合複製の静的検査）", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.ok(!/^function (msg|tabInfo|requireHttpUrl|requireHttpTab|guardWrite)\(/m.test(bg), "ガード純関数の旧定義が残っていない");
  assert.ok(!/^const WRITE_CMDS/m.test(bg), "WRITE_CMDSの旧定義が残っていない");
  assert.ok(bg.includes("rinkaGuards.guardWrite("), "guardWriteはrinkaGuards経由");
  assert.ok(bg.includes("rinkaGuards.requireEntryOrigin("), "origin固定の呼び出しがある");
  assert.ok(bg.includes("rinkaGuards.sudoUrlAllowed("), "sudo境界照合はbackgroundで計算している");
  assert.ok(!bg.includes("function sudoUrlAllowed"), "in-pageへの境界照合複製が残っていない（真偽のみ渡す）");
  assert.ok(bg.includes("entryActiveTabOrigin"), "突入時originの記録がある");
  assert.ok(bg.includes("rinkaGuards.requireFetchOrigin("), "fetch_urlのorigin限定はrinkaGuards経由");
  assert.ok(bg.includes("openedTabs"), "自開タブ集合の追跡がある");
});

test("ext: background.jsのread_storage/src実装の静的検査", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.ok(bg.includes('cmd === "storage/get"'), "storage/getのcmdハンドラがある");
  assert.ok(bg.includes("localStorage.getItem"), "localStorage.getItemで読む（getItemのみで書かない）");
  assert.ok(bg.includes("sessionStorage.getItem"), "sessionStorage.getItemで読む（getItemのみで書かない）");
  assert.ok(!bg.includes("localStorage.setItem") && !bg.includes("sessionStorage.setItem"), "page storageへの書込みは無い");
  assert.ok(bg.includes("SRC_TAGS"), "page_probeのsrc欄はSRC_TAGSで該当タグを限定している");
  assert.ok(bg.includes("runInPage(storageArgs.tabId, storageFunc"), "storage/getはarea付きでrunInPage経由");
});

test("ext: background.jsのpage_probe checked欄実装の静的検査（v0.4.5・仕様会議第7回）", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  const toolsSrc = readFileSync(join(ROOT, "native-host", "src", "tools.ts"), "utf8");
  assert.ok(bg.includes("CHECKED_TYPES"), "checked欄はCHECKED_TYPESでinput種別を限定している");
  assert.ok(bg.includes("checked: checked,"), "probe応答要素にchecked欄がある");
  assert.ok(bg.includes("el.checked === true"), "checkedはel.checkedの読み取りのみ");
  assert.ok(toolsSrc.includes("checkedはinput[type=checkbox/radio]のみ真偽値"), "page_probe説明にcheckedの言及がある");
});

test("guards: xpi配布物とmanifest: guards/errors/capabilitiesがbackgroundより先に読まれる", () => {
  const manifestRaw: unknown = JSON.parse(readFileSync(join(ROOT, "extension", "manifest.json"), "utf8"));
  const manifest = expectRecord(manifestRaw, "manifest");
  const bgField = expectRecord(manifest.background, "background");
  const scripts = expectArray(bgField.scripts, "scripts");
  assert.deepEqual(scripts, ["guards.js", "errors.js", "capabilities.js", "background.js"], "共有scriptがbackgroundより先に読み込まれる");
  const outPath = buildExtensionXpi(ROOT, join(tmp, "xpi-guards"));
  const records = readCentralDirectory(readFileSync(outPath));
  assert.deepEqual(
    records.map((r) => r.name),
    [
      "manifest.json", "options.html", "options.css", "capabilities.js", "options.js",
      "guards.js", "errors.js", "background.js", "icons/icon.svg",
      "icons/icon-16.png", "icons/icon-32.png", "icons/icon-48.png",
      "icons/icon-64.png", "icons/icon-96.png", "icons/icon-128.png",
    ],
    "実xpiにguards.js・errors.js・options・PNG iconsが入っている"
  );
});

test("ext: page_probeのpasswordマスク（v0.4.6・平文valueを返さない）", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.ok(bg.includes("isPassword"), "password判定がある");
  assert.ok(bg.includes('(isPassword ? "***" : cut(el.value))'), "password欄は***にマスクしてからcut対象にする");
  assert.ok(!/cut\(el\.value\)\s*: null/.test(bg.replace(/\(isPassword \? "\*\*\*" : cut\(el\.value\)\)/, "")), "マスクを迂回する平文value経路が残っていない");
  const toolsSrc = readFileSync(join(ROOT, "native-host", "src", "tools.ts"), "utf8");
  assert.ok(toolsSrc.includes("***にマスク"), "page_probe説明にマスクの明記がある");
});

test("ext: open_tab直後about:blankレース対策（v0.4.6・openedTabOrigins・fail-closed維持）", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.ok(bg.includes("openedTabOrigins.set(tab.id, rinkaGuards.originOf(args.url))"), "tabs/openで開いたURLのoriginを記録");
  assert.ok(bg.includes("openedTabOrigins.get(t.id)"), "net/fetchはabout:blank時に記録originへフォールバック");
  assert.ok(bg.includes("openedTabOrigins.clear()"), "切断時に全消去（fail-closed）");
  assert.ok(bg.includes("openedTabOrigins.delete(tabId)"), "ユーザー側でタブが閉じられたら削除");
  assert.ok(bg.includes("openedTabOrigins.delete(args.tabId)"), "tabs/closeで削除");
  assert.ok(bg.includes("openedTabOrigins.set(args.tabId, rinkaGuards.originOf(args.url))"), "tabs/navigateで自開タブのoriginを記録し直す");
});

test("host: rinka-host.sh diagnose 5層復旧診断（A4・汎用HTTPSとTailscale分離）", () => {
  const sh = readFileSync(join(ROOT, "native-host", "install", "rinka-host.sh"), "utf8");
  assert.ok(sh.includes('"${1:-}" == "diagnose"'), "diagnoseサブコマンドがある");
  const layers = ["L1 host到達", "L2 トークン", "L3 handshake", "L3 tools/list", "L4 上流経路", "L4 Tailscale", "L5 Vibe Work側登録"];
  for (const layer of layers) {
    assert.ok(sh.includes(layer), layer + " の層がある");
  }
  assert.ok(sh.includes('"${1:-}" == "--tailscale"'), "Tailscale固有検査の明示フラグがある");
  assert.ok(sh.includes("tools/list"), "tools/listでツールカタログ件数を数える");
  assert.ok(sh.includes("enddate"), "ts.net証明書の残日数チェックがある");
  assert.ok(!sh.includes("host/funnel落ち"), "Funnel限定の接続断文言を残さない");
});

// ============ 12. fillFunc（background.jsのin-page入力関数・contenteditable対応 v0.4.7） ============

/**
 * background.js から fillFunc 宣言だけを切り出してNode上に載せる。
 * fillFunc は executeScript の直列化でin-pageに渡る自己完結関数なので、外部の補助関数に依存してはならない
 * （この切り出しに成功すること自体が自己完結性の機械検査になる）。
 * 依存（document/Event/InputEvent）は共通loaderの引数で偽物を束ねて注入する。
 */
const loadFillFunc = (
  doc: unknown,
  eventCtor: unknown,
  inputEventCtor: unknown,
): ((fields: unknown, sudoFill: unknown, sudoAllowed: unknown) => Record<string, unknown>) => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  const m = bg.match(/\nfunction fillFunc\(fields, sudoFill, sudoAllowed\) \{[\s\S]*?\n\}\n/);
  if (m === null) throw fail("fillFunc宣言（自己完結での切り出し）");
  const loaded = loadHostFunction(m[0], "fillFunc", { document: doc, Event: eventCtor, InputEvent: inputEventCtor });
  const fn = expectFn(loaded, "fillFunc");
  return (fields: unknown, sudoFill: unknown, sudoAllowed: unknown): Record<string, unknown> =>
    expectRecord(fn(fields, sudoFill, sudoAllowed), "fillFunc結果");
};

/** 偽Event（contenteditableフォールバックがnew Event/input合成に使う分の形状）。 */
const FakeEventCtor = function FakeEvent(this: { type: string; bubbles: boolean }, type: string, init?: { bubbles?: boolean }) {
  this.type = type;
  this.bubbles = init?.bubbles === true;
};

/** 偽InputEvent（beforeinput合成のinputType/dataの確認用）。 */
const FakeInputEventCtor = function FakeInputEvent(
  this: { type: string; bubbles: boolean; inputType: string; data: unknown },
  type: string,
  init?: { bubbles?: boolean; inputType?: string; data?: unknown },
) {
  this.type = type;
  this.bubbles = init?.bubbles === true;
  this.inputType = typeof init?.inputType === "string" ? init.inputType : "";
  this.data = init?.data;
};

type FakeEventRecord = { type: string; bubbles: boolean; inputType?: string; data?: unknown };

/**
 * 偽ページ（document + 要素）。querySelectorAllは登録したselectorにだけ応じる。
 * execResult=falseのとき document.execCommand が false を返す（非対応環境のフォールバック検査用）。
 */
const makeFakePage = (execResult: boolean) => {
  type FakeEl = {
    tagName: string;
    isContentEditable: boolean;
    type?: string;
    options: { value: string }[];
    value: string;
    textContent: string;
    events: FakeEventRecord[];
    focusCount: { n: number };
    focus: () => void;
    dispatchEvent: (ev: unknown) => boolean;
  };
  const bySelector: Record<string, FakeEl[]> = {};
  const execCalls: unknown[][] = [];
  const selectedContents: unknown[] = [];
  const selState = { removed: 0, added: 0 };
  const addEl = (selector: string, spec: { tag: string; editable?: boolean; type?: string; options?: string[] }): FakeEl => {
    const events: FakeEventRecord[] = [];
    const focusCount = { n: 0 };
    const el: FakeEl = {
      tagName: spec.tag.toUpperCase(),
      isContentEditable: spec.editable === true,
      type: spec.type,
      options: (spec.options ?? []).map((v) => ({ value: v })),
      value: "",
      textContent: "",
      events,
      focusCount,
      focus: () => { focusCount.n += 1; },
      dispatchEvent: (ev: unknown) => {
        const rec = expectRecord(ev, "event");
        const recorded: FakeEventRecord = {
          type: expectString(rec.type, "event.type"),
          bubbles: rec.bubbles === true,
        };
        if (rec.inputType !== undefined) recorded.inputType = expectString(rec.inputType, "event.inputType");
        if (rec.data !== undefined) recorded.data = rec.data;
        events.push(recorded);
        return true;
      },
    };
    bySelector[selector] = [...(bySelector[selector] ?? []), el];
    return el;
  };
  const doc = {
    querySelectorAll: (sel: string): FakeEl[] => bySelector[sel] ?? [],
    execCommand: (cmd: unknown, ui: unknown, value: unknown): boolean => {
      execCalls.push([cmd, ui, value]);
      return execResult;
    },
    createRange: () => ({ selectNodeContents: (n: unknown) => { selectedContents.push(n); } }),
    getSelection: () => ({
      removeAllRanges: () => { selState.removed += 1; },
      addRange: () => { selState.added += 1; },
    }),
  };
  const fill = loadFillFunc(doc, FakeEventCtor, FakeInputEventCtor);
  return { addEl, fill, execCalls, selectedContents, selState };
};

test("fillFunc: contenteditable要素は事前検査を通り execCommand insertText で入る（v0.4.7）", () => {
  const page = makeFakePage(true);
  const editor = page.addEl("#editor", { tag: "div", editable: true });
  const name = page.addEl("#name", { tag: "input", type: "text" });
  const r = page.fill(
    [
      { selector: "#editor", value: "こんにちはエディタ" },
      { selector: "#name", value: "なまえ" },
    ],
    false,
    false,
  );
  assert.equal(r.ok, true, "contenteditableとinputの混在バッチが通る");
  const fieldsOut = expectArray(r.fields, "fields");
  assert.equal(expectNumber(expectRecord(fieldsOut[0], "fields[0]").valueLength, "valueLength"), "こんにちはエディタ".length);
  assert.equal(expectNumber(expectRecord(fieldsOut[1], "fields[1]").valueLength, "valueLength"), "なまえ".length);
  // contenteditable側: focus → 全選択 → execCommand("insertText")。合成イベントは撃たない（ブラウザがinputを発火する）
  assert.equal(editor.focusCount.n, 1, "contenteditableはfocusしてから入れる");
  assert.equal(page.selectedContents[0], editor, "全選択（Range.selectNodeContents）で既存内容を選ぶ");
  assert.deepEqual(page.execCalls, [["insertText", false, "こんにちはエディタ"]], "execCommand insertTextで挿入");
  assert.equal(editor.events.length, 0, "execCommand経路では合成input/beforeinputを撃たない");
  assert.equal(editor.value, "", "contenteditableにvalueは書かない（textContent編集）");
  // input側は従来どおり
  assert.equal(name.value, "なまえ");
  assert.deepEqual(name.events.map((e) => e.type), ["input", "change"], "input欄はinput+change合成");
});

test("fillFunc: execCommand不対応環境はフォールバック（全選択→textContent置換→beforeinput/input合成）", () => {
  const page = makeFakePage(false);
  const editor = page.addEl("#editor", { tag: "div", editable: true });
  const value = "フォールバック本文";
  const r = page.fill([{ selector: "#editor", value }], false, false);
  assert.equal(r.ok, true, "execCommandがfalseでもフォールバックで入る");
  assert.equal(editor.textContent, value, "textContentを値で置換");
  assert.equal(page.selectedContents.length, 2, "全選択はexecCommand前とフォールバック前の2回");
  assert.deepEqual(
    editor.events.map((e) => e.type),
    ["beforeinput", "input"],
    "beforeinput→inputの順で合成",
  );
  const before = editor.events[0];
  assert.equal(before.inputType, "insertText", "beforeinputはinputType=insertText");
  assert.equal(before.data, value, "beforeinputのdataに値");
  assert.equal(before.bubbles, true, "beforeinputはbubbles");
  assert.equal(editor.events[1].bubbles, true, "inputもbubbles");
  assert.equal(expectNumber(expectRecord(expectArray(r.fields, "fields")[0], "fields[0]").valueLength, "valueLength"), value.length);
});

test("fillFunc: contenteditableでない素のdivは新文言で拒否", () => {
  const page = makeFakePage(true);
  page.addEl("#plain", { tag: "div" });
  const r = page.fill([{ selector: "#plain", value: "x" }], false, false);
  assert.equal(r.ok, false);
  assert.equal(
    expectString(r.error, "error"),
    "fill: 対象は input/textarea/select/contenteditable のみです: #plain",
    "エラー文言はcontenteditable込みの新文言",
  );
});

test("fillFunc: 既存拒否の不変（0件・複数件・未対応input種別・select option・password sudo）", () => {
  const page = makeFakePage(true);
  page.addEl("#one", { tag: "input", type: "text" });
  page.addEl("#file", { tag: "input", type: "file" });
  page.addEl("#pw", { tag: "input", type: "password" });
  page.addEl("#sel", { tag: "select", options: ["1", "2"] });
  assert.equal(
    expectString(page.fill([{ selector: "#none", value: "x" }], false, false).error, "error"),
    "fill: セレクタに一致する要素がありません: #none",
  );
  page.addEl("#one", { tag: "input", type: "text" }); // 2要素目で複数ヒット
  assert.equal(
    expectString(page.fill([{ selector: "#one", value: "x" }], false, false).error, "error"),
    "fill: セレクタが複数要素に一致します: #one",
  );
  assert.equal(
    expectString(page.fill([{ selector: "#file", value: "x" }], false, false).error, "error"),
    "fill: このinput種別は拒否です（type=file）: #file",
  );
  assert.equal(
    expectString(page.fill([{ selector: "#sel", value: "3" }], false, false).error, "error"),
    "fill: selectにこの値のoptionがありません: #sel",
  );
  assert.equal(
    expectString(page.fill([{ selector: "#pw", value: "x" }], false, false).error, "error"),
    "fill: password欄への入力はRINKA_SUDO_FILL設定で許可されたときのみ可能です",
  );
  assert.equal(
    expectString(page.fill([{ selector: "#pw", value: "x" }], true, false).error, "error"),
    "fill: このURLはRINKA_SUDO_FILL_URLSの境界照合に通りません（origin完全一致＋パス境界）",
    "sudo有効でも境界照合までは通らない",
  );
});

test("fillFunc: input/select正常系は不変（value設定＋input/change合成・selectはoption検査を通って設定）", () => {
  const page = makeFakePage(true);
  const box = page.addEl("#box", { tag: "textarea" });
  const sel = page.addEl("#sel", { tag: "select", options: ["1", "2"] });
  const r = page.fill(
    [
      { selector: "#box", value: "複数行\n本文" },
      { selector: "#sel", value: "2" },
    ],
    false,
    false,
  );
  assert.equal(r.ok, true);
  assert.equal(box.value, "複数行\n本文", "textareaはvalueで入る");
  assert.equal(sel.value, "2", "selectは既存optionのvalueだけ入る");
  assert.deepEqual(box.events.map((e) => e.type), ["input", "change"]);
  assert.deepEqual(sel.events.map((e) => e.type), ["input", "change"]);
  assert.equal(page.execCalls.length, 0, "input/textarea/selectにはexecCommandを使わない");
});

test("ext: background.js/tools.tsのcontenteditable対応の静的検査（v0.4.7）", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.ok(bg.includes("el.isContentEditable === true"), "contenteditable判定はisContentEditable（属性直読みでなく真正値）");
  assert.ok(bg.includes('document.execCommand("insertText"'), "execCommand insertTextで挿入");
  assert.ok(bg.includes("fill: 対象は input/textarea/select/contenteditable のみです"), "拒否文言はcontenteditable込み");
  const toolsSrc = readFileSync(join(ROOT, "native-host", "src", "tools.ts"), "utf8");
  assert.ok(toolsSrc.includes("contenteditable"), "page_fill説明にcontenteditableの明記");
  const fixture = readFileSync(join(ROOT, "test", "fixtures", "contenteditable.html"), "utf8");
  assert.ok(fixture.includes('<label for="text-input">'), "inputへlabelを関連付ける");
  assert.ok(fixture.includes('<label for="sel">'), "selectへlabelを関連付ける");
});
