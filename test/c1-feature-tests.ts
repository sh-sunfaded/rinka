/** C1 page_key: addon側のguardとbackgroundの合成key実行を固定する。host側の検査はnative-hostのgo testへ移行済み。 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { api, record } from "./helpers/common.ts";
import { evaluateExtensionFile, evaluateTestSource, loadExtensionGlobal } from "./helpers/vm-loader.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tab = { tabId: 7, url: "https://example.invalid/", title: "例", active: true };

const loadGuards = (): Record<string, unknown> =>
  record(loadExtensionGlobal(ROOT, "guards.js", "rinkaGuards"));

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
  for (const name of ["guards.js", "errors.js", "capabilities.js", "page-functions.js", "background.js"]) {
    evaluateExtensionFile(ROOT, name, context);
  }
  evaluateTestSource('openedTabs.add(7); selfTabs.add(7); mode = "write"; entryActiveTabId = 7; entryActiveTabOrigin = "https://example.invalid";', context);
  return { context, events, calls };
};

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
  evaluateTestSource('mode = "read";', env.context);
  await assert.rejects(Promise.resolve(handle(request)), /WRITE状態/);
  assert.equal(env.calls.script, 1);
  evaluateTestSource('mode = "write"; entryActiveTabOrigin = "https://other.invalid";', env.context);
  await assert.rejects(Promise.resolve(handle(request)), /別のサイト/);
  assert.equal(env.calls.script, 1);
});

