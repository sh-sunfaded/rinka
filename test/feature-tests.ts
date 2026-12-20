/**
 * rinka test/feature-tests.ts: v0.5.0 実装計画の機能別 suite。
 * A1: 構造化 error code。既存 test/run-tests.ts の110件とは独立に実行する。
 *
 * 実行: node --experimental-strip-types --no-warnings test/feature-tests.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { createAddonBackend } from "../native-host/src/backend.ts";
import { createAudit } from "../native-host/src/audit.ts";
import type { Config } from "../native-host/src/config.ts";
import { handleRpcMessage, isRpcOk } from "../native-host/src/mcp.ts";
import { callTool } from "../native-host/src/tools.ts";
import { isRecord } from "../native-host/src/types.ts";
import { buildExtensionXpi, readCentralDirectory } from "../tools/build-xpi.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "rinka-feature-test-"));

const expectRecord = (v: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(v)) throw new Error(`テスト内部エラー: ${what}がrecordでない`);
  return v;
};

const expectString = (v: unknown, what: string): string => {
  if (typeof v !== "string") throw new Error(`テスト内部エラー: ${what}が文字列でない`);
  return v;
};

const callApi = (api: Record<string, unknown>, name: string, args: unknown[]): unknown => {
  const fn = api[name];
  if (typeof fn !== "function") throw new Error(`テスト内部エラー: ${name}が関数でない`);
  return fn(...args);
};

const loadAddonErrors = (): Record<string, unknown> => {
  const context: Record<string, unknown> = {};
  runInNewContext(readFileSync(join(ROOT, "extension", "errors.js"), "utf8"), context);
  return expectRecord(context.rinkaErrors, "rinkaErrors");
};

const loadNativeErrors = () => import("../native-host/src/errors.ts");

const testConfig = (): Config => ({
  host: "127.0.0.1",
  port: 0,
  token: "x".repeat(40),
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
});

const structuredCode = (e: unknown, native: typeof import("../native-host/src/errors.ts")): string | null => {
  const payload = native.toStructuredError(e);
  return payload === null ? null : payload.code;
};

test("A1 addon: 原因別codeと loading→viewer→permission→fetch の優先順位", () => {
  const api = loadAddonErrors();
  const cases = [
    { cause: new Error("Tab is still loading"), context: { url: "https://example.invalid/", status: "loading" }, code: "TAB_NOT_LOADED" },
    { cause: new Error("Missing host permission for the tab"), context: { url: "https://api.example.invalid/api-docs", status: "complete", hostPermissionGranted: true }, code: "VIEWER_UNSUPPORTED" },
    { cause: new Error("Missing host permission for the tab"), context: { url: "https://example.invalid/manual.pdf", status: "complete", hostPermissionGranted: false }, code: "HOST_PERMISSION_DENIED" },
    { cause: new Error("Missing host permission for the tab"), context: { url: "about:addons", status: "complete", hostPermissionGranted: true }, code: "HOST_PERMISSION_DENIED" },
    { cause: new Error("Extension missing host permission"), context: { url: "https://example.invalid/", status: "complete", hostPermissionGranted: false }, code: "HOST_PERMISSION_DENIED" },
    { cause: new Error("Failed to fetch"), context: { url: "https://example.invalid/", status: "complete", fetchCause: "DNS failure" }, code: "FETCH_FAILED" },
    { cause: new Error("Failed to fetch https://example.invalid/権限"), context: { url: "https://example.invalid/権限", status: "complete" }, code: "FETCH_FAILED" },
    { cause: new Error("unexpected scripting failure"), context: { url: "https://example.invalid/", status: "complete" }, code: "INJECTION_FAILED" },
  ];
  for (const c of cases) {
    const classified = expectRecord(callApi(api, "classify", [c.cause, c.context]), c.code);
    assert.equal(classified.code, c.code);
  }
  const nativeHost = expectRecord(callApi(api, "makeError", ["NATIVE_HOST_UNAVAILABLE", "spawn failed"]), "native host");
  assert.equal(nativeHost.code, "NATIVE_HOST_UNAVAILABLE");
});

test("A1 addon: 権限案内はHOST_PERMISSION_DENIEDだけ・rawCauseは500字・serialize", () => {
  const api = loadAddonErrors();
  for (const code of ["TAB_NOT_LOADED", "VIEWER_UNSUPPORTED", "INJECTION_FAILED", "FETCH_FAILED", "NATIVE_HOST_UNAVAILABLE"]) {
    const e = expectRecord(callApi(api, "makeError", [code, "raw"]), code);
    const message = expectString(e.message, "message");
    assert.ok(!message.includes("about:addons"), `${code}に権限案内を出さない`);
  }
  const permitted = expectRecord(callApi(api, "makeError", ["HOST_PERMISSION_DENIED", "raw"]), "permission");
  assert.ok(expectString(permitted.message, "message").includes("about:addons"));
  const longCause = expectRecord(callApi(api, "makeError", ["INJECTION_FAILED", "😀".repeat(600)]), "long");
  assert.equal(expectString(longCause.rawCause, "rawCause"), "😀".repeat(500));
  const emptyCause = expectRecord(callApi(api, "makeError", ["INJECTION_FAILED", undefined]), "empty");
  assert.equal(emptyCause.rawCause, "");
  const reclassifiedEmpty = expectRecord(callApi(api, "classify", [emptyCause, {}]), "reclassified empty");
  assert.equal(reclassifiedEmpty.rawCause, "");
  const serialized = expectRecord(callApi(api, "serialize", [longCause]), "serialized");
  assert.equal(serialized.errorCode, "INJECTION_FAILED");
  assert.equal(serialized.rawCause, longCause.rawCause);
  assert.equal(serialized.error, longCause.message);
  const legacy = expectRecord(callApi(api, "serialize", [new Error("legacy")]), "legacy");
  assert.equal(legacy.error, "legacy");
  assert.equal(legacy.errorCode, undefined);
  assert.equal(legacy.rawCause, undefined);
});

test("A1 native: makeError/toStructuredErrorと送信失敗・timeoutはNATIVE_HOST_UNAVAILABLE", async (t) => {
  const native = await loadNativeErrors();
  const addon = loadAddonErrors();
  assert.ok(Array.isArray(addon.CODES));
  assert.deepEqual([...addon.CODES].sort(), [...native.ERROR_CODES].sort());
  const addonMessages = expectRecord(addon.MESSAGES, "addon messages");
  for (const code of native.ERROR_CODES) {
    assert.equal(addonMessages[code], native.ERROR_MESSAGES[code], `${code}のmessageがaddonとhostで一致する`);
  }
  const made = native.makeError("FETCH_FAILED", "DNS failure");
  assert.deepEqual(native.toStructuredError(made), { code: "FETCH_FAILED", message: made.message, rawCause: "DNS failure" });
  assert.equal(native.toStructuredError(new Error("legacy")), null);
  assert.equal(native.isErrorCode("NOT_A_CODE"), false);
  assert.equal(native.clipRawCause("😀".repeat(600)), "😀".repeat(500));
  assert.equal(native.clipRawCause(undefined), "");
  const invalidCode = native.fromAddonError("legacy message", "NOT_A_CODE", "untrusted raw");
  assert.equal(invalidCode.message, "legacy message");
  assert.equal(native.toStructuredError(invalidCode), null);

  const sendFailure = createAddonBackend(() => {
    throw new Error("port closed");
  });
  await assert.rejects(sendFailure.listTabs(), (e: unknown) => structuredCode(e, native) === "NATIVE_HOST_UNAVAILABLE");

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timeout = createAddonBackend(() => {});
  const pending = timeout.listTabs();
  pending.catch(() => {});
  t.mock.timers.tick(15000);
  await assert.rejects(pending, (e: unknown) => structuredCode(e, native) === "NATIVE_HOST_UNAVAILABLE");
});

test("A1 backend: addonのcode/rawCauseを復元し、従来errorは従来のままreject", async () => {
  const native = await loadNativeErrors();
  const structured = createAddonBackend(() => {});
  const p = structured.readTab(7);
  p.catch(() => {});
  structured.onMessage({ t: "resp", id: 1, ok: false, error: "利用者向けmessage", errorCode: "VIEWER_UNSUPPORTED", rawCause: "pdf.js injection failed" });
  await assert.rejects(p, (e: unknown) => {
    const payload = native.toStructuredError(e);
    return payload !== null && payload.code === "VIEWER_UNSUPPORTED" && payload.message === "利用者向けmessage" && payload.rawCause === "pdf.js injection failed";
  });

  const legacy = createAddonBackend(() => {});
  const legacyPromise = legacy.readTab(7);
  legacyPromise.catch(() => {});
  legacy.onMessage({ t: "resp", id: 1, ok: false, error: "タブがない" });
  await assert.rejects(legacyPromise, (e: unknown) => e instanceof Error && e.message === "タブがない" && native.toStructuredError(e) === null);
});

test("A1 addon→backend→MCP: structuredContent.errorと従来textを両方返す", async () => {
  const addon = loadAddonErrors();
  const sent: Record<string, unknown>[] = [];
  const backend = createAddonBackend((o) => sent.push(o));
  const deps = { config: testConfig(), audit: createAudit(join(tmp, "a1-mcp-audit.jsonl"), () => "2026-12-19T00:00:00.000Z"), backend, now: () => 0 };
  const pending = handleRpcMessage({ jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "read_tab", arguments: { tabId: 7 } } }, deps);
  for (let i = 0; i < 20 && sent.length === 0; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(sent.length, 1);
  const req = expectRecord(sent[0], "request");
  const classified = expectRecord(callApi(addon, "classify", [new Error("Extension missing host permission"), { url: "https://example.invalid/", status: "complete" }]), "classified");
  const serialized = expectRecord(callApi(addon, "serialize", [classified]), "serialized");
  backend.onMessage({ t: "resp", id: req.id, ok: false, ...serialized });
  const response = await pending;
  assert.ok(isRpcOk(response));
  assert.ok(response !== null);
  assert.equal(response.result.isError, true);
  const structured = expectRecord(response.result.structuredContent, "structuredContent");
  const error = expectRecord(structured.error, "error");
  assert.equal(error.code, "HOST_PERMISSION_DENIED");
  assert.equal(typeof error.message, "string");
  assert.equal(typeof error.rawCause, "string");
  const content = response.result.content;
  assert.ok(Array.isArray(content));
  const first = expectRecord(content[0], "content[0]");
  assert.ok(expectString(first.text, "text").startsWith("rinka tool error: "));
});

test("A1 MCP: 非構造化errorにはstructuredContentを追加せず後方互換を保つ", async () => {
  const backend = createAddonBackend(() => {});
  backend.readTab = async (): Promise<never> => {
    throw new Error("legacy boom");
  };
  const deps = { config: testConfig(), audit: createAudit(join(tmp, "a1-legacy-audit.jsonl"), () => "2026-12-19T00:00:00.000Z"), backend, now: () => 0 };
  const response = await handleRpcMessage({ jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "read_tab", arguments: { tabId: 7 } } }, deps);
  assert.ok(isRpcOk(response));
  assert.ok(response !== null);
  assert.equal(response.result.isError, true);
  assert.equal(response.result.structuredContent, undefined);
  const content = response.result.content;
  assert.ok(Array.isArray(content));
  assert.ok(expectString(expectRecord(content[0], "content[0]").text, "text").includes("legacy boom"));
});

test("A1 background: runInPage/read/capture/wait/fetchとresp送信がclassifierへ接続されている", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.ok(bg.includes("rinkaErrors.classify"));
  assert.ok(bg.includes('rinkaErrors.makeError("FETCH_FAILED"'));
  assert.ok(bg.includes('rinkaErrors.makeError("HOST_PERMISSION_DENIED"'));
  assert.ok(bg.includes("errorCode") && bg.includes("rawCause"));
  assert.ok(bg.includes("rinkaErrors.serialize(e)"));
  assert.ok(bg.includes('browser.permissions.contains({ origins: ["<all_urls>"] })'));
  assert.ok(bg.includes("rinkaErrors.classify(e, await errorContext(tab))"));
  assert.ok(bg.includes("rinkaErrors.classify(e, await errorContext(tab, fetchErr ?? \"fetch failed\"))"));
  assert.ok(!bg.includes("JSON/PDFビューアのタブ、権限不足、または読込未完了が考えられます。権限が未許可なら"));
});

test("A1/B2 distribution: manifestとXPIにshared capabilitiesを正しいscript順で含める", () => {
  const manifest = expectRecord(JSON.parse(readFileSync(join(ROOT, "extension", "manifest.json"), "utf8")), "manifest");
  const background = expectRecord(manifest.background, "background");
  assert.deepEqual(background.scripts, ["guards.js", "errors.js", "capabilities.js", "background.js"]);
  const out = buildExtensionXpi(ROOT, join(tmp, "xpi"));
  assert.deepEqual(readCentralDirectory(readFileSync(out)).map((r) => r.name), [
    "manifest.json", "options.html", "options.css", "capabilities.js", "options.js",
    "guards.js", "errors.js", "background.js", "icons/icon.svg",
    "icons/icon-16.png", "icons/icon-32.png", "icons/icon-48.png",
    "icons/icon-64.png", "icons/icon-96.png", "icons/icon-128.png",
  ]);
});

test("A1 field test: 未読込・JSON・pdf.js・権限取消しの観察点がある", () => {
  const field = readFileSync(join(ROOT, "tools", "field-test.sh"), "utf8");
  for (const marker of ["RINKA_FT_UNLOADED_TAB_ID", "RINKA_FT_JSON_TAB_ID", "RINKA_FT_PDF_TAB_ID", "RINKA_FT_PERMISSION_TAB_ID", "structured_error_ok", "TAB_NOT_LOADED", "VIEWER_UNSUPPORTED", "HOST_PERMISSION_DENIED"]) {
    assert.ok(field.includes(marker), marker);
  }
});

// ============ B2: optional data collection consent ============

const loadAddonCapabilities = (): Record<string, unknown> => {
  const source = readFileSync(join(ROOT, "extension", "capabilities.js"), "utf8");
  const raw: unknown = new Function(`${source}\nreturn globalThis.rinkaCapabilities;`)();
  return expectRecord(raw, "rinkaCapabilities");
};

const sensitiveDeps = (backend: ReturnType<typeof createAddonBackend>, name: string, sudoFill = false) => ({
  config: { ...testConfig(), sudoFill, sudoFillUrls: sudoFill ? ["https://example.invalid"] : [] },
  audit: createAudit(join(tmp, `b2-${name}.jsonl`), () => "2026-12-19T00:00:00.000Z"),
  backend,
  now: () => 0,
});

const grant = (backend: ReturnType<typeof createAddonBackend>, dataCollection: string[]): void => {
  backend.onMessage({ t: "capabilities", dataCollection });
};

test("B2 addon capabilities: 未知・重複を除き、既定OFFとrequest/removeの引数を固定する", async () => {
  const api = loadAddonCapabilities();
  assert.deepEqual(callApi(api, "normalize", [undefined]), []);
  assert.deepEqual(callApi(api, "normalize", [{ data_collection: ["authenticationInfo", "unknown", "authenticationInfo"] }]), ["authenticationInfo"]);
  assert.throws(() => callApi(api, "require", [[], "personallyIdentifyingInfo"]), /personallyIdentifyingInfo/);
  assert.throws(() => callApi(api, "require", [[], "authenticationInfo"]), /authenticationInfo/);

  let granted: string[] = [];
  const calls: unknown[] = [];
  const permissions = {
    getAll: async () => ({ data_collection: granted }),
    request: async (value: unknown) => { calls.push(["request", value]); granted = ["authenticationInfo"]; return true; },
    remove: async (value: unknown) => { calls.push(["remove", value]); granted = []; return true; },
  };
  await callApi(api, "set", [permissions, "authenticationInfo", true]);
  await callApi(api, "set", [permissions, "authenticationInfo", false]);
  assert.deepEqual(calls, [
    ["request", { data_collection: ["authenticationInfo"] }],
    ["remove", { data_collection: ["authenticationInfo"] }],
  ]);
});

test("B2 host capabilities: 初期値は空で、通知の付与・取消し・不正値をfail-closedに扱う", async () => {
  const { requireCapability } = await import("../native-host/src/capabilities.ts");
  const backend = createAddonBackend(() => {});
  assert.deepEqual(backend.getCapabilities(), []);
  assert.throws(() => requireCapability(backend, "authenticationInfo"), /authenticationInfo/);
  grant(backend, ["authenticationInfo", "authenticationInfo", "unknown"]);
  assert.deepEqual(backend.getCapabilities(), ["authenticationInfo"]);
  assert.doesNotThrow(() => requireCapability(backend, "authenticationInfo"));
  grant(backend, []);
  assert.deepEqual(backend.getCapabilities(), []);
  assert.throws(() => requireCapability(backend, "authenticationInfo"), /authenticationInfo/);
  backend.onMessage({ t: "capabilities", dataCollection: "authenticationInfo" });
  assert.deepEqual(backend.getCapabilities(), []);
});

test("B2 host fetch_url: Authorizationだけを大文字小文字問わず既定拒否し、付与と取消しを即反映する", async () => {
  const backend = createAddonBackend(() => { throw new Error("拒否後にnative messagingへ到達しました"); });
  let seen = 0;
  backend.fetchUrl = async () => {
    seen += 1;
    return { status: 200, ok: true, contentType: "text/plain", body: "ok" };
  };
  const deps = sensitiveDeps(backend, "fetch");
  const auth = { url: "https://example.invalid/", method: "GET", headers: [{ name: "aUtHoRiZaTiOn", value: "Bearer secret" }] };
  await assert.rejects(callTool("fetch_url", auth, deps), /authenticationInfo/);
  assert.equal(seen, 0, "未許可のAuthorizationはbackendへ到達しないこと");
  await callTool("fetch_url", { url: "https://example.invalid/", method: "GET", headers: [{ name: "Accept", value: "text/plain" }] }, deps);
  assert.equal(seen, 1, "通常headerは従来通り同意不要");
  grant(backend, ["authenticationInfo"]);
  await callTool("fetch_url", auth, deps);
  assert.equal(seen, 2);
  grant(backend, []);
  await assert.rejects(callTool("fetch_url", auth, deps), /authenticationInfo/);
  assert.equal(seen, 2, "取消し後は再びbackendへ到達しないこと");
});

test("B2 host page_fill: personal infoを必須にし、sudo hostではauthentication infoも必須にする", async () => {
  const backend = createAddonBackend(() => { throw new Error("拒否後にnative messagingへ到達しました"); });
  backend.onMessage({ t: "mode", v: "write" });
  let seen = 0;
  backend.pageFill = async (tabId, fields) => {
    seen += 1;
    return { tab: { tabId, url: "https://example.invalid/", title: "例", active: true }, tabAfter: { tabId, url: "https://example.invalid/", title: "例", active: true }, navigation: "unknown", fields: fields.map((f) => ({ selector: f.selector, valueLength: f.value.length })) };
  };
  const args = { tabId: 7, fields: [{ selector: "#q", value: "secret" }] };
  const normal = sensitiveDeps(backend, "fill-normal");
  await assert.rejects(callTool("page_fill", args, normal), /personallyIdentifyingInfo/);
  assert.equal(seen, 0);
  grant(backend, ["personallyIdentifyingInfo"]);
  await callTool("page_fill", args, normal);
  assert.equal(seen, 1);

  const sudo = sensitiveDeps(backend, "fill-sudo", true);
  await assert.rejects(callTool("page_fill", args, sudo), /authenticationInfo/);
  assert.equal(seen, 1, "sudo hostでauth未許可ならfillへ到達しないこと");
  grant(backend, ["personallyIdentifyingInfo", "authenticationInfo"]);
  await callTool("page_fill", args, sudo);
  assert.equal(seen, 2);
  grant(backend, ["authenticationInfo"]);
  await assert.rejects(callTool("page_fill", args, sudo), /personallyIdentifyingInfo/);
  assert.equal(seen, 2);
});

test("B2 macro: dryRunはデータを収集しないので同意不要だが、実行stepは同じcapabilityを強制する", async () => {
  const backend = createAddonBackend(() => { throw new Error("拒否後にnative messagingへ到達しました"); });
  backend.onMessage({ t: "mode", v: "write" });
  backend.openTab = async (url, active) => ({ tab: { tabId: 7, url, title: "例", active } });
  backend.pageFill = async () => { throw new Error("未許可のmacro stepがbackendへ到達しました"); };
  const deps = sensitiveDeps(backend, "macro");
  const steps = [
    { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
    { call: "page_fill", tab: "t1", args: { fields: [{ selector: "#q", value: "secret" }] } },
  ];
  const dry = await callTool("run_macro", { dryRun: true, steps }, deps);
  assert.equal(dry.ok, true);
  const actual = await callTool("run_macro", { dryRun: false, steps }, deps);
  assert.equal(actual.ok, false);
  assert.match(JSON.stringify(actual), /personallyIdentifyingInfo/);
});

const loadBackgroundForCapabilities = (initial: string[]) => {
  let granted = initial;
  const calls = { fetch: 0, script: 0 };
  const tab = { id: 7, url: "https://example.invalid/", title: "例", active: true, status: "complete" };
  const listener = () => {};
  const context: Record<string, unknown> = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    fetch: async () => {
      calls.fetch += 1;
      return { status: 200, ok: true, headers: { get: () => "text/plain" }, text: async () => "ok" };
    },
    browser: {
      permissions: {
        getAll: async () => ({ data_collection: granted }),
        contains: async () => true,
        onAdded: { addListener: listener },
        onRemoved: { addListener: listener },
      },
      runtime: { onMessage: { addListener: listener } },
      action: { onClicked: { addListener: listener }, setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
      tabs: {
        onRemoved: { addListener: listener },
        query: async () => [tab],
        get: async () => tab,
      },
      scripting: {
        executeScript: async () => {
          calls.script += 1;
          return [{ result: { ok: true, fields: [] } }];
        },
      },
    },
  };
  for (const name of ["guards.js", "errors.js", "capabilities.js", "background.js"]) {
    runInNewContext(readFileSync(join(ROOT, "extension", name), "utf8"), context);
  }
  runInNewContext('openedTabs.add(7); selfTabs.add(7); mode = "write"; entryActiveTabId = 7; entryActiveTabOrigin = "https://example.invalid";', context);
  return { context, calls, setGranted: (value: string[]) => { granted = value; } };
};

test("B2 background: 同意なしのfetch/fillは実APIへ到達せず、付与後に成功して取消しで再拒否する", async () => {
  const env = loadBackgroundForCapabilities([]);
  const authFetch = { cmd: "net/fetch", args: { url: "https://example.invalid/", method: "GET", headers: [{ name: "Authorization", value: "Bearer secret" }] } };
  await assert.rejects(Promise.resolve(callApi(env.context, "handleReq", [authFetch])), /authenticationInfo/);
  assert.equal(env.calls.fetch, 0);
  await callApi(env.context, "handleReq", [{ cmd: "net/fetch", args: { url: "https://example.invalid/", method: "GET", headers: [] } }]);
  assert.equal(env.calls.fetch, 1);

  const fill = { cmd: "page/fill", args: { tabId: 7, fields: [{ selector: "#q", value: "secret" }], sudoFill: false, sudoFillUrls: [] } };
  await assert.rejects(Promise.resolve(callApi(env.context, "handleReq", [fill])), /personallyIdentifyingInfo/);
  assert.equal(env.calls.script, 0);
  env.setGranted(["personallyIdentifyingInfo"]);
  await callApi(env.context, "handleReq", [fill]);
  assert.equal(env.calls.script, 1);
  const sudoFill = { cmd: "page/fill", args: { ...fill.args, sudoFill: true, sudoFillUrls: ["https://example.invalid"] } };
  await assert.rejects(Promise.resolve(callApi(env.context, "handleReq", [sudoFill])), /authenticationInfo/);
  assert.equal(env.calls.script, 1, "sudo fillはauth同意なしでin-pageへ到達しないこと");
  env.setGranted(["personallyIdentifyingInfo", "authenticationInfo"]);
  await callApi(env.context, "handleReq", [authFetch]);
  await callApi(env.context, "handleReq", [fill]);
  await callApi(env.context, "handleReq", [sudoFill]);
  assert.equal(env.calls.fetch, 2);
  assert.equal(env.calls.script, 3);
  env.setGranted([]);
  await assert.rejects(Promise.resolve(callApi(env.context, "handleReq", [authFetch])), /authenticationInfo/);
  await assert.rejects(Promise.resolve(callApi(env.context, "handleReq", [fill])), /personallyIdentifyingInfo/);
  assert.equal(env.calls.fetch, 2);
  assert.equal(env.calls.script, 3);
});

await import("./c1-feature-tests.ts");
await import("./c2-feature-tests.ts");
await import("./c3-feature-tests.ts");
await import("./c4-feature-tests.ts");
await import("./c5-feature-tests.ts");
await import("./c6-feature-tests.ts");
await import("./c7-feature-tests.ts");
await import("./c8-feature-tests.ts");
await import("./c9-feature-tests.ts");
await import("./c10-feature-tests.ts");
await import("./c11-feature-tests.ts");
