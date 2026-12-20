// C10 select aggregates and honest post-operation navigation expectations.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { createAddonBackend } from "../native-host/src/backend.ts";
import type { AddonBackend } from "../native-host/src/backend.ts";
import { createAudit } from "../native-host/src/audit.ts";
import type { Config } from "../native-host/src/config.ts";
import { callTool } from "../native-host/src/tools.ts";
import type { ToolDeps } from "../native-host/src/tools.ts";
import { isRecord } from "../native-host/src/types.ts";
import type { SelectInfo, TabInfo } from "../native-host/src/types.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tempDir = (name: string): string => mkdtempSync(join(tmpdir(), `rinka-c10-${name}-`));

const expectRecord = (value: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(`テスト内部エラー: ${what}がrecordでない`);
  return value;
};

const expectArray = (value: unknown, what: string): unknown[] => {
  if (!Array.isArray(value)) throw new Error(`テスト内部エラー: ${what}が配列でない`);
  return value;
};

const callApi = (api: Record<string, unknown>, name: string, args: unknown[]): unknown => {
  const fn = api[name];
  if (typeof fn !== "function") throw new Error(`テスト内部エラー: ${name}が関数でない`);
  return fn(...args);
};

const testConfig = (home: string): Config => ({
  host: "127.0.0.1",
  port: 0,
  token: "x".repeat(40),
  readMaxBytes: 65536,
  screenshotMaxBytes: 4194304,
  historyMaxRows: 20,
  auditPath: join(home, "audit.jsonl"),
  macrosPath: join(home, "macros.json"),
  macroAdmin: false,
  writeTimeoutSec: 1800,
  sudoFill: false,
  sudoFillUrls: [],
  fillMaxBytes: 4096,
  macroBudgetSec: 300,
  sliceChars: 100000,
  macroMaxResponseBytes: null,
});

type HarnessState = {
  navigation: string;
  afterUrl: string;
  afterNull: boolean;
  selects: SelectInfo[];
  override: ((cmd: string, args: Record<string, unknown>, base: Record<string, unknown>) => Record<string, unknown>) | null;
};

const operationCommands = new Set([
  "tabs/navigate", "tabs/reload", "tabs/back", "tabs/forward",
  "page/click", "page/fill", "page/scroll", "page/key",
]);

const selectedFixtures = (): SelectInfo[] => [
  { index: 0, id: "first", name: "first", multiple: false, optionCount: 2, options: [
    { value: "a", text: "A", selected: true },
    { value: "b", text: "B", selected: false },
  ] },
  { index: 1, id: "second", name: "second", multiple: false, optionCount: 1, options: [
    { value: "c", text: "C", selected: true },
  ] },
];

const createHarness = (home: string) => {
  const requests: Record<string, unknown>[] = [];
  const state: HarnessState = {
    navigation: "committed",
    afterUrl: "https://example.invalid/after",
    afterNull: false,
    selects: selectedFixtures(),
    override: null,
  };
  let backend: AddonBackend | null = null;
  backend = createAddonBackend((outgoing) => {
    requests.push(outgoing);
    const id = outgoing.id;
    const cmd = outgoing.cmd;
    const args = isRecord(outgoing.args) ? outgoing.args : {};
    if (typeof id !== "number" || typeof cmd !== "string" || backend === null) {
      throw new Error("C10 test backend: invalid outgoing request");
    }
    const tabId = typeof args.tabId === "number" ? args.tabId : 99;
    const tab: TabInfo = { tabId, url: "https://example.invalid/", title: "C10", active: true };
    let result: Record<string, unknown>;
    if (cmd === "tabs/list") {
      result = { tabs: [tab] };
    } else if (cmd === "tabs/open") {
      result = { tab: { ...tab, url: typeof args.url === "string" ? args.url : tab.url } };
    } else if (cmd === "tabs/close") {
      result = { tab };
    } else if (cmd === "selects/list") {
      result = { tab, selects: state.selects };
    } else if (operationCommands.has(cmd)) {
      result = {
        tab,
        tabAfter: state.afterNull ? null : { ...tab, url: state.afterUrl },
        navigation: state.navigation,
      };
      if (cmd === "page/click") result.element = "a#top";
      if (cmd === "page/fill") {
        const fields = Array.isArray(args.fields) ? args.fields : [];
        result.fields = fields.map((field) => {
          if (!isRecord(field) || typeof field.selector !== "string" || typeof field.value !== "string") {
            throw new Error("C10 test backend: invalid fill field");
          }
          return { selector: field.selector, valueLength: field.value.length };
        });
      }
      if (cmd === "page/scroll") result.scrollY = 600;
      if (cmd === "page/key") {
        result.key = args.key;
        result.times = args.times;
      }
    } else {
      throw new Error(`C10 test backend: unexpected cmd ${cmd}`);
    }
    if (state.override !== null) result = state.override(cmd, args, result);
    backend.onMessage({ t: "resp", id, ok: true, result });
  });
  if (backend === null) throw new Error("C10 test backend: initialization failed");
  backend.onMessage({ t: "mode", v: "write" });
  backend.onMessage({
    t: "capabilities",
    dataCollection: ["personallyIdentifyingInfo", "authenticationInfo"],
    storageAreas: ["local", "session", "cookie", "indexeddb"],
  });
  const auditPath = join(home, "audit.jsonl");
  const deps: ToolDeps = {
    config: testConfig(home),
    audit: createAudit(auditPath, () => "2026-12-20T00:00:00.000Z"),
    backend,
    now: () => 0,
  };
  return { backend, deps, state, requests, auditPath };
};

const auditText = (path: string): string => existsSync(path) ? readFileSync(path, "utf8") : "";

const openThen = (call: string, args: Record<string, unknown>, expect?: Record<string, unknown>) => [
  { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
  { call, tab: "t1", args, ...(expect === undefined ? {} : { expect }) },
];

const directOperationCalls = (backend: AddonBackend): (() => Promise<unknown>)[] => [
  () => backend.navigateTab(7, "https://example.invalid/after"),
  () => backend.reloadTab(7, false),
  () => backend.goTab(7, "back"),
  () => backend.goTab(7, "forward"),
  () => backend.pageClick(7, { selector: "a#top" }),
  () => backend.pageFill(7, [{ selector: "#q", value: "rinka" }], { fill: false, urls: [] }),
  () => backend.pageScroll(7, "down", 100),
  () => backend.pageKey(7, "Enter", 1),
];

test("C10 select: ordered aggregates・actual optionCount・truncation flag・audit non-leakage", async (t) => {
  const home = tempDir("select-aggregate");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { deps, state, auditPath } = createHarness(home);
  const result = await callTool("select_options", { tabId: 7, selector: "select" }, deps);
  assert.deepEqual(result.selectedValues, ["a", "c"]);
  assert.deepEqual(result.selectedTexts, ["A", "C"]);
  assert.equal(result.optionCount, 3);
  assert.equal(result.selectionTruncated, false);
  assert.equal(typeof result.content, "string", "existing wrapped content remains");
  assert.ok(!auditText(auditPath).includes("selectedTexts"), "aggregate values are not audited");

  state.selects = [{ ...selectedFixtures()[0], optionCount: 3 }];
  const optionCapped = await callTool("select_options", { tabId: 7, selector: "select" }, deps);
  assert.equal(optionCapped.selectionTruncated, true);
  assert.equal(optionCapped.optionCount, 3, "optionCount uses the actual per-select count");

  state.selects = Array.from({ length: 8 }, (_, index) => ({
    index,
    id: `s${index}`,
    name: `s${index}`,
    multiple: false,
    optionCount: 1,
    options: [{ value: String(index), text: String(index), selected: true }],
  }));
  const selectCapped = await callTool("select_options", { tabId: 7, selector: "select" }, deps);
  assert.equal(selectCapped.selectionTruncated, true, "eight returned selects may hide more selects");

  const cutValue = "x".repeat(60) + "…";
  state.selects = [{ ...selectedFixtures()[0], options: [
    { value: cutValue, text: "A", selected: true },
    { value: "b", text: "B", selected: false },
  ] }];
  const stringCapped = await callTool("select_options", { tabId: 7, selector: "select" }, deps);
  assert.equal(stringCapped.selectionTruncated, true, "the existing 60-character cut also makes exact identity incomplete");
});

test("C10 select response cap: top-level aggregates cannot bypass RINKA_READ_MAX_BYTES", async (t) => {
  const home = tempDir("select-cap");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { deps } = createHarness(home);
  const full = await callTool("select_options", { tabId: 7, selector: "select" }, deps);
  const content = full.content;
  assert.equal(typeof content, "string");
  if (typeof content !== "string") throw new Error("test internal: content expected");
  const rawJson = content.replace(/<\/?rinka-page-content[^>]*>/g, "").trim();
  const contentBytes = Buffer.byteLength(rawJson, "utf8");
  deps.config.readMaxBytes = contentBytes + 1;
  await assert.rejects(
    callTool("select_options", { tabId: 7, selector: "select" }, deps),
    /上限/,
    "content alone fits, but content plus structured aggregates must not bypass the cap",
  );
});

test("C10 select expect: static vocabulary・exact ordered match・truncated data fails closed", async (t) => {
  const home = tempDir("select-expect");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { deps, state, requests, auditPath } = createHarness(home);
  const args = { selector: "select" };
  const good = await callTool("run_macro", {
    dryRun: false,
    steps: openThen("select_options", args, { selectedValues: ["a", "c"], selectedTexts: ["A", "C"], optionCount: 3 }),
  }, deps);
  assert.equal(good.ok, true);

  const reordered = await callTool("run_macro", {
    dryRun: false,
    steps: openThen("select_options", args, { selectedValues: ["c", "a"] }),
  }, deps);
  assert.equal(reordered.ok, false);
  assert.equal(reordered.stoppedReason, "expectUnmet");

  state.selects = [{ ...selectedFixtures()[0], optionCount: 3 }];
  const truncated = await callTool("run_macro", {
    dryRun: false,
    steps: openThen("select_options", args, { selectedValues: ["a"], optionCount: 3 }),
  }, deps);
  assert.equal(truncated.ok, false);
  assert.equal(truncated.stoppedReason, "expectUnmet", "partial enumeration must not produce a false exact match");

  const cutValue = "x".repeat(60) + "…";
  state.selects = [{ ...selectedFixtures()[0], options: [
    { value: cutValue, text: "A", selected: true },
    { value: "b", text: "B", selected: false },
  ] }];
  const stringTruncated = await callTool("run_macro", {
    dryRun: false,
    steps: openThen("select_options", args, { selectedValues: [cutValue] }),
  }, deps);
  assert.equal(stringTruncated.stoppedReason, "expectUnmet", "a cut value must not prove exact identity");

  const beforeInvalid = requests.length;
  for (const expect of [
    { selectedValues: "a" },
    { selectedTexts: [1] },
    { optionCount: -1 },
    { optionCount: 1.5 },
    { selectedValues: Array.from({ length: 401 }, () => "x") },
    { bogus: "x" },
  ]) {
    await assert.rejects(callTool("run_macro", { steps: openThen("select_options", args, expect) }, deps));
  }
  assert.equal(requests.length, beforeInvalid, "invalid expectations never reach the backend");
  const secret = "C10-SECRET-EXPECT";
  await callTool("run_macro", { steps: openThen("select_options", args, { selectedTexts: [secret] }) }, deps);
  assert.ok(!auditText(auditPath).includes(secret), "acceptance audit does not record expected option text");
});

test("C10 backend: all operation methods require valid tabAfter/navigation and reject malformed states", async (t) => {
  const home = tempDir("backend-shape");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { backend, state } = createHarness(home);
  for (const call of directOperationCalls(backend)) {
    const result = expectRecord(await call(), "valid operation");
    assert.equal(result.navigation, "committed");
    assert.equal(expectRecord(result.tabAfter, "tabAfter").url, "https://example.invalid/after");
  }

  state.override = (_cmd, _args, base) => {
    const result = { ...base };
    delete result.navigation;
    return result;
  };
  for (const call of directOperationCalls(backend)) {
    await assert.rejects(call(), /navigation|操作後/, "missing navigation fails closed for every operation");
  }

  state.override = null;
  state.afterNull = true;
  state.navigation = "unknown";
  const unknown = expectRecord(await backend.reloadTab(7, false), "null unknown");
  assert.equal(unknown.tabAfter, null);
  assert.equal(unknown.navigation, "unknown");
  state.navigation = "committed";
  await assert.rejects(backend.reloadTab(7, false), /tabAfter|navigation/);
  state.afterNull = false;
  state.navigation = "later";
  await assert.rejects(backend.pageScroll(7, "down", 100), /navigation|操作後/);
});

const backgroundCommands = () => [
  { cmd: "tabs/navigate", args: { tabId: 7, url: "https://example.invalid/after" } },
  { cmd: "tabs/reload", args: { tabId: 7, bypassCache: false } },
  { cmd: "tabs/back", args: { tabId: 7 } },
  { cmd: "tabs/forward", args: { tabId: 7 } },
  { cmd: "page/click", args: { tabId: 7, selector: "a#top" } },
  { cmd: "page/fill", args: { tabId: 7, fields: [{ selector: "#q", value: "rinka" }], sudoFill: false, sudoFillUrls: [] } },
  { cmd: "page/scroll", args: { tabId: 7, direction: "down", amount: 100 } },
  { cmd: "page/key", args: { tabId: 7, key: "Enter", times: 1 } },
];

const loadBackground = (afterStatus: string, afterUrl: string, failAfter: boolean) => {
  const before = { id: 7, url: "https://example.invalid/", title: "before", active: true, status: "complete" };
  const after = { ...before, url: afterUrl, title: "after", status: afterStatus };
  let gets = 0;
  const listener = () => {};
  const context: Record<string, unknown> = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    document: {},
    fetch: async () => { throw new Error("unexpected extension fetch"); },
    browser: {
      permissions: {
        getAll: async () => ({ data_collection: ["personallyIdentifyingInfo", "authenticationInfo"] }),
        contains: async () => true,
        onAdded: { addListener: listener },
        onRemoved: { addListener: listener },
      },
      runtime: { onMessage: { addListener: listener } },
      action: { onClicked: { addListener: listener }, setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: listener } },
      tabs: {
        onRemoved: { addListener: listener },
        query: async () => [before],
        get: async () => {
          gets += 1;
          if (gets % 2 === 1) return before;
          if (failAfter) throw new Error("post-operation get failed");
          return after;
        },
        update: async () => after,
        reload: async () => {},
        create: async () => before,
        remove: async () => {},
      },
      scripting: { executeScript: async () => { throw new Error("runInPage must be stubbed"); } },
    },
  };
  for (const name of ["guards.js", "errors.js", "capabilities.js", "background.js"]) {
    runInNewContext(readFileSync(join(ROOT, "extension", name), "utf8"), context);
  }
  runInNewContext(`
    runInPage = async (tabId, func, args) => {
      if (func === clickFunc) return { element: "a#top" };
      if (func === fillFunc) return { fields: args[0].map((field) => ({ selector: field.selector, valueLength: field.value.length })) };
      if (func === scrollFunc) return { scrollY: 600 };
      if (func === keyFunc) return { key: args[0], times: args[1] };
      return { ok: true };
    };
    mode = "write";
    selfTabs.add(7);
    openedTabs.add(7);
    entryActiveTabId = 7;
    entryActiveTabOrigin = "https://example.invalid";
  `, context);
  return context;
};

test("C10 background: every operation returns an immediate after snapshot and committed only for complete plus URL change", async () => {
  const committed = loadBackground("complete", "https://example.invalid/after", false);
  for (const request of backgroundCommands()) {
    const result = expectRecord(await callApi(committed, "handleReq", [request]), request.cmd);
    assert.equal(result.navigation, "committed", request.cmd);
    assert.equal(expectRecord(result.tabAfter, "tabAfter").url, "https://example.invalid/after", request.cmd);
  }

  const pending = loadBackground("loading", "https://example.invalid/after", false);
  const unknown = loadBackground("complete", "https://example.invalid/", false);
  const missing = loadBackground("complete", "https://example.invalid/after", true);
  for (const request of backgroundCommands()) {
    const pendingResult = expectRecord(await callApi(pending, "handleReq", [request]), request.cmd);
    assert.equal(pendingResult.navigation, "pending", request.cmd);
    const unknownResult = expectRecord(await callApi(unknown, "handleReq", [request]), request.cmd);
    assert.equal(unknownResult.navigation, "unknown", `${request.cmd}: same-URL complete is not committed`);
    const missingResult = expectRecord(await callApi(missing, "handleReq", [request]), request.cmd);
    assert.equal(missingResult.navigation, "unknown", request.cmd);
    assert.equal(missingResult.tabAfter, null, `${request.cmd}: failed after-get is not fabricated`);
  }
});

test("C10 macro navigation: urlContains uses tabAfter only when committed; pending/unknown/null fail closed", async (t) => {
  const home = tempDir("navigation-expect");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { deps, state } = createHarness(home);
  const clickArgs = { selector: "a#top" };
  const committed = await callTool("run_macro", {
    dryRun: false,
    steps: openThen("page_click", clickArgs, { urlContains: "after" }),
  }, deps);
  assert.equal(committed.ok, true);

  for (const navigation of ["pending", "unknown"]) {
    state.navigation = navigation;
    const result = await callTool("run_macro", {
      dryRun: false,
      steps: openThen("page_click", clickArgs, { urlContains: "after" }),
    }, deps);
    assert.equal(result.ok, false, navigation);
    assert.equal(result.stoppedReason, "expectUnmet", navigation);
  }
  state.afterNull = true;
  state.navigation = "unknown";
  const missing = await callTool("run_macro", {
    dryRun: false,
    steps: openThen("page_click", clickArgs, { urlContains: "after" }),
  }, deps);
  assert.equal(missing.stoppedReason, "expectUnmet");

  state.afterNull = false;
  state.afterUrl = "https://example.invalid/after";
  state.navigation = "committed";
  const fillArgs = { fields: [{ selector: "#q", value: "rinka" }] };
  const combined = await callTool("run_macro", {
    dryRun: false,
    steps: openThen("page_fill", fillArgs, { valueLengths: [5], urlContains: "after" }),
  }, deps);
  assert.equal(combined.ok, true, "page_fill checks both valueLengths and transition URL");
  state.navigation = "pending";
  const combinedPending = await callTool("run_macro", {
    dryRun: false,
    steps: openThen("page_fill", fillArgs, { valueLengths: [5], urlContains: "after" }),
  }, deps);
  assert.equal(combinedPending.stoppedReason, "expectUnmet");
});

test("C10 tool guidance: transition expectations direct pending/unknown users to wait_tab", async (t) => {
  const home = tempDir("guidance");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { deps } = createHarness(home);
  const source = readFileSync(join(ROOT, "native-host", "src", "tools.ts"), "utf8");
  assert.ok(source.includes("wait_tab"), "wait_tab guidance exists");
  assert.ok(source.includes("selectionTruncated"), "select truncation is documented in the tool source");
  const result = await callTool("run_macro", { steps: openThen("navigate_tab", { url: "https://example.invalid/after" }, { urlContains: "after" }) }, deps);
  assert.equal(result.ok, true, "dryRun accepts transition urlContains statically");
  assert.equal(deps.backend.getMode(), "write");
});
