/** C1 page_key: 固定語彙の合成keyだけを、既存WRITE/対象/origin guardを通して実行する。 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { createAddonBackend } from "../native-host/src/backend.ts";
import { createAudit } from "../native-host/src/audit.ts";
import { callTool, TOOLS } from "../native-host/src/tools.ts";
import { isRecord } from "../native-host/src/types.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "rinka-c1-test-"));
const tab = { tabId: 7, url: "https://example.invalid/", title: "例", active: true };

const record = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error("test internal: record expected");
  return value;
};

const api = (value: unknown, name: string): ((...args: unknown[]) => unknown) => {
  const fn = record(value)[name];
  if (typeof fn !== "function") throw new Error(`test internal: ${name} is not a function`);
  return fn;
};

const config = () => ({
  host: "127.0.0.1",
  port: 0,
  token: "x".repeat(40),
  readMaxBytes: 65536,
  screenshotMaxBytes: 4194304,
  historyMaxRows: 20,
  auditPath: join(tmp, "audit.jsonl"),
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

const deps = (backend: ReturnType<typeof createAddonBackend>, name: string) => ({
  config: config(),
  audit: createAudit(join(tmp, `${name}.jsonl`), () => "2026-12-19T00:00:00.000Z"),
  backend,
  now: () => 0,
});

const loadGuards = (): Record<string, unknown> => {
  const source = readFileSync(join(ROOT, "extension", "guards.js"), "utf8");
  const value: unknown = new Function(`${source}\nreturn globalThis.rinkaGuards;`)();
  return record(value);
};

const loadBackground = () => {
  const events: Record<string, unknown>[] = [];
  const calls = { script: 0 };
  const listener = () => {};
  const activeElement = {
    tagName: "INPUT",
    id: "q",
    dispatchEvent: (event: Record<string, unknown>) => {
      events.push(event);
      return true;
    },
  };
  const context: Record<string, unknown> = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    document: { activeElement },
    KeyboardEvent: function (type: string, init: Record<string, unknown>) {
      return {
        type,
        key: String(init.key),
        bubbles: init.bubbles === true,
        cancelable: init.cancelable === true,
        isTrusted: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      };
    },
    fetch: async () => { throw new Error("unexpected extension fetch"); },
    browser: {
      permissions: {
        getAll: async () => ({ data_collection: [] }),
        contains: async () => true,
        onAdded: { addListener: listener },
        onRemoved: { addListener: listener },
      },
      runtime: { onMessage: { addListener: listener } },
      action: { onClicked: { addListener: listener }, setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
      tabs: {
        onRemoved: { addListener: listener },
        query: async () => [{ id: 7, url: tab.url, title: tab.title, active: true, status: "complete" }],
        get: async () => ({ id: 7, url: tab.url, title: tab.title, active: true, status: "complete" }),
      },
      scripting: {
        executeScript: async (request: Record<string, unknown>) => {
          calls.script += 1;
          const fn = request.func;
          const args = Array.isArray(request.args) ? request.args : [];
          if (typeof fn !== "function") throw new Error("test internal: func expected");
          const result = await fn(...args);
          return [{ result }];
        },
      },
    },
  };
  for (const name of ["guards.js", "errors.js", "capabilities.js", "background.js"]) {
    runInNewContext(readFileSync(join(ROOT, "extension", name), "utf8"), context);
  }
  runInNewContext('openedTabs.add(7); selfTabs.add(7); mode = "write"; entryActiveTabId = 7; entryActiveTabOrigin = "https://example.invalid";', context);
  return { context, events, calls };
};

test("C1 host: page_keyは13 key・times 1..20・modifier/未知argを拒否し、WRITEと監査を通す", async () => {
  const backend = createAddonBackend(() => { throw new Error("unexpected native request"); });
  backend.onMessage({ t: "mode", v: "write" });
  let seen = 0;
  backend.pageKey = async (tabId, key, times) => {
    seen += 1;
    return { tab: { ...tab, tabId }, tabAfter: { ...tab, tabId }, navigation: "unknown", key, times };
  };
  const d = deps(backend, "host");
  const result = await callTool("page_key", { tabId: 7, key: "Enter", times: 2 }, d);
  assert.equal(result.key, "Enter");
  assert.equal(result.times, 2);
  assert.equal(seen, 1);
  for (const args of [
    { tabId: 7, key: "F5" },
    { tabId: 7, key: "Enter", times: 0 },
    { tabId: 7, key: "Enter", times: 21 },
    { tabId: 7, key: "Enter", ctrlKey: true },
    { tabId: 7, key: "Enter", modifiers: ["Shift"] },
  ]) {
    await assert.rejects(callTool("page_key", args, d));
  }
  assert.equal(seen, 1, "invalid args must not reach backend");
  backend.onMessage({ t: "mode", v: "read" });
  await assert.rejects(callTool("page_key", { tabId: 7, key: "Enter" }, d), /WRITE状態/);
  assert.equal(TOOLS.filter((tool) => tool.name === "page_key").length, 1);
  const audit = readFileSync(join(tmp, "host.jsonl"), "utf8");
  assert.ok(audit.includes('"key":"Enter"') && audit.includes('"times":2') && audit.includes('"write":1'));
});

test("C1 backend: page/keyのcmdと応答のtab/key/timesを厳格検査する", async () => {
  const sent: Record<string, unknown>[] = [];
  const backend = createAddonBackend((value) => { sent.push(value); });
  const pending = backend.pageKey(7, "Tab", 3);
  const request = record(sent[0]);
  assert.equal(request.cmd, "page/key");
  assert.deepEqual(request.args, { tabId: 7, key: "Tab", times: 3 });
  const id = request.id;
  if (typeof id !== "number") throw new Error("test internal: id expected");
  backend.onMessage({ t: "resp", id, ok: true, result: { tab, tabAfter: tab, navigation: "unknown", key: "Enter", times: 3 } });
  await assert.rejects(pending, /fail-closed/);

  const wrongTab = backend.pageKey(7, "Tab", 3);
  const wrongTabRequest = record(sent[1]);
  const wrongTabId = wrongTabRequest.id;
  if (typeof wrongTabId !== "number") throw new Error("test internal: id expected");
  backend.onMessage({ t: "resp", id: wrongTabId, ok: true, result: { tab: { ...tab, tabId: 8 }, tabAfter: { ...tab, tabId: 8 }, navigation: "unknown", key: "Tab", times: 3 } });
  await assert.rejects(wrongTab, /fail-closed/);

  const ok = backend.pageKey(7, "Tab", 3);
  const second = record(sent[2]);
  const secondId = second.id;
  if (typeof secondId !== "number") throw new Error("test internal: id expected");
  backend.onMessage({ t: "resp", id: secondId, ok: true, result: { tab, tabAfter: tab, navigation: "unknown", key: "Tab", times: 3 } });
  const result = await ok;
  assert.equal(result.key, "Tab");
  assert.equal(result.times, 3);
  assert.equal(result.navigation, "unknown");
});

test("C1 addon guards: page/keyをWRITEに分類し、hostと同一の語彙・回数・未知argを拒否する", () => {
  const guards = loadGuards();
  const commands = guards.WRITE_CMDS;
  if (!(commands instanceof Set)) throw new Error("test internal: WRITE_CMDS expected");
  assert.ok(commands.has("page/key"));
  const validate = api(guards, "requirePageKeyArgs");
  const keys = ["Enter", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Backspace", "Delete"];
  for (const key of keys) {
    assert.deepEqual(validate({ tabId: 7, key }), { tabId: 7, key, times: 1 });
  }
  assert.deepEqual(validate({ tabId: 7, key: "Escape" }), { tabId: 7, key: "Escape", times: 1 });
  assert.deepEqual(validate({ tabId: 7, key: "PageDown", times: 20 }), { tabId: 7, key: "PageDown", times: 20 });
  for (const args of [
    { tabId: 7, key: "F5" },
    { tabId: 7, key: "Enter", times: 0 },
    { tabId: 7, key: "Enter", times: 21 },
    { tabId: 7, key: "Enter", shiftKey: true },
    { tabId: 7, key: "Enter", extra: true },
  ]) {
    assert.throws(() => validate(args));
  }
});

test("C1 background: activeElementへkeydown/keyupを合成し、READ・対象外origin・reserved keyを実行前に拒否する", async () => {
  const env = loadBackground();
  const handle = api(env.context, "handleReq");
  const request = { cmd: "page/key", args: { tabId: 7, key: "ArrowDown", times: 2 } };
  const result = record(await handle(request));
  assert.equal(result.key, "ArrowDown");
  assert.equal(result.times, 2);
  assert.equal(env.calls.script, 1);
  assert.deepEqual(env.events.map((event) => event.type), ["keydown", "keyup", "keydown", "keyup"]);
  for (const event of env.events) {
    assert.equal(event.key, "ArrowDown");
    assert.equal(event.isTrusted, false);
    assert.equal(event.ctrlKey, false);
    assert.equal(event.metaKey, false);
    assert.equal(event.altKey, false);
    assert.equal(event.shiftKey, false);
  }
  await assert.rejects(Promise.resolve(handle({ cmd: "page/key", args: { tabId: 7, key: "F5" } })));
  assert.equal(env.calls.script, 1);
  runInNewContext('mode = "read";', env.context);
  await assert.rejects(Promise.resolve(handle(request)), /WRITE状態/);
  assert.equal(env.calls.script, 1);
  runInNewContext('mode = "write"; entryActiveTabOrigin = "https://other.invalid";', env.context);
  await assert.rejects(Promise.resolve(handle(request)), /別のサイト/);
  assert.equal(env.calls.script, 1);
});

test("C1 macro: page_keyをdryRunと実stepへ接続する", async () => {
  assert.equal(TOOLS.filter((tool) => tool.name === "page_key").length, 1);
  const backend = createAddonBackend(() => { throw new Error("unexpected native request"); });
  backend.onMessage({ t: "mode", v: "write" });
  backend.openTab = async (url, active) => ({ tab: { tabId: 7, url, title: "例", active } });
  backend.pageKey = async (tabId, key, times) => ({ tab: { ...tab, tabId }, tabAfter: { ...tab, tabId }, navigation: "unknown", key, times });
  backend.listTabs = async () => ({ tabs: [tab] });
  const d = deps(backend, "macro");
  const steps = [
    { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
    { call: "page_key", tab: "t1", args: { key: "Enter", times: 2 } },
  ];
  const dry = await callTool("run_macro", { dryRun: true, steps }, d);
  assert.equal(dry.ok, true);
  const actual = await callTool("run_macro", { dryRun: false, steps }, d);
  assert.equal(actual.ok, true);
  assert.match(JSON.stringify(actual), /"key":"Enter"/);
});
