/**
 * rinka test/feature-tests.ts: v0.5.0 実装計画の機能別 suite。
 * A1: 構造化 error code。既存 test/run-tests.ts の29件とは独立に実行する。
 * host側の検査はnative-hostのgo testへ移行済みで、ここはextension側だけを扱う。
 *
 * 実行: node --experimental-strip-types --no-warnings test/feature-tests.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { callApi, compareText, expectRecord, expectString } from "./helpers/common.ts";
import { browserInteractionStub } from "./helpers/browser.ts";
import { evaluateExtensionFile, evaluateTestSource, loadExtensionGlobal } from "./helpers/vm-loader.ts";
import { buildExtensionXpi, readCentralDirectory } from "../tools/build-xpi.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "rinka-feature-test-"));

const loadAddonErrors = (): Record<string, unknown> => {
  const context: Record<string, unknown> = {};
  evaluateExtensionFile(ROOT, "errors.js", context);
  return expectRecord(context.rinkaErrors, "rinkaErrors");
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

test("A1 native: addonとGo hostのerror code・messageが一致する", () => {
  const addon = loadAddonErrors();
  const source = readFileSync(join(ROOT, "native-host", "internal", "host", "errors.go"), "utf8");
  const shared = expectString(source.match(/var ErrorMessages = map\[string\]string\{([\s\S]*?)\n\}/)?.[1], "ErrorMessages block");
  const messages = new Map([...shared.matchAll(/^\t"([A-Z_]+)":\s+"([^"]*)",$/gm)].map((m) => [m[1], m[2]]));
  assert.ok(Array.isArray(addon.CODES));
  assert.deepEqual([...addon.CODES].sort(compareText), [...messages.keys()].sort(compareText));
  const addonMessages = expectRecord(addon.MESSAGES, "addon messages");
  for (const [code, message] of messages) {
    assert.equal(addonMessages[code], message, `${code}のmessageがaddonとhostで一致する`);
  }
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
  assert.deepEqual(background.scripts, ["guards.js", "errors.js", "capabilities.js", "page-functions.js", "background.js"]);
  const out = buildExtensionXpi(ROOT, join(tmp, "xpi"));
  assert.deepEqual(readCentralDirectory(readFileSync(out)).map((r) => r.name), [
    "manifest.json", "options.html", "options.css", "capabilities.js", "options.js",
    "guards.js", "errors.js", "page-functions.js", "background.js", "icons/icon.svg",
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

const loadAddonCapabilities = (): Record<string, unknown> =>
  expectRecord(loadExtensionGlobal(ROOT, "capabilities.js", "rinkaCapabilities"), "rinkaCapabilities");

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
      ...browserInteractionStub(tab, listener),
      scripting: {
        executeScript: async () => {
          calls.script += 1;
          return [{ result: { ok: true, fields: [] } }];
        },
      },
    },
  };
  for (const name of ["guards.js", "errors.js", "capabilities.js", "page-functions.js", "background.js"]) {
    evaluateExtensionFile(ROOT, name, context);
  }
  evaluateTestSource('openedTabs.add(7); selfTabs.add(7); mode = "write"; entryActiveTabId = 7; entryActiveTabOrigin = "https://example.invalid";', context);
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
await import("./c10-feature-tests.ts");
await import("./c11-feature-tests.ts");
