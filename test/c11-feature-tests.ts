// C11 Unicode code-point slicing and explicit response paging.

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
import { validateEnvironment } from "../native-host/src/config.ts";
import type { Config } from "../native-host/src/config.ts";
import { callTool, TOOLS, validateToolArgs } from "../native-host/src/tools.ts";
import type { ToolDeps } from "../native-host/src/tools.ts";
import { isRecord } from "../native-host/src/types.ts";
import type { PageRequest, TabInfo } from "../native-host/src/types.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tempDir = (name: string): string => mkdtempSync(join(tmpdir(), `rinka-c11-${name}-`));

const expectRecord = (value: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(`テスト内部エラー: ${what}がrecordでない`);
  return value;
};

const expectString = (value: unknown, what: string): string => {
  if (typeof value !== "string") throw new Error(`テスト内部エラー: ${what}が文字列でない`);
  return value;
};

const callApi = (api: Record<string, unknown>, name: string, args: unknown[]): unknown => {
  const fn = api[name];
  if (typeof fn !== "function") throw new Error(`テスト内部エラー: ${name}が関数でない`);
  return fn(...args);
};

const testConfig = (home: string, overrides: Partial<Config> = {}): Config => ({
  host: "127.0.0.1",
  port: 0,
  token: "x".repeat(40),
  readMaxBytes: 10 * 1024 * 1024,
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
  ...overrides,
});

const unwrap = (value: unknown): string => {
  const text = expectString(value, "wrapped content");
  const prefix = "<rinka-page-content untrusted=\"true\">\n";
  const suffix = "\n</rinka-page-content>";
  assert.ok(text.startsWith(prefix) && text.endsWith(suffix), "untrusted wrapperが不正");
  return text.slice(prefix.length, text.length - suffix.length);
};

const auditText = (path: string): string => existsSync(path) ? readFileSync(path, "utf8") : "";

/** runInNewContext内のオブジェクトは別realmのprototypeを持つため、deepStrictEqualの前にJSONでhost realmへ正規化する。 */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

type HarnessOptions = {
  text?: string;
  via?: "fetch";
  config?: Partial<Config>;
  override?: ((cmd: string, args: Record<string, unknown>, base: Record<string, unknown>) => Record<string, unknown>) | null;
};

const createHarness = (home: string, options: HarnessOptions = {}) => {
  const requests: Record<string, unknown>[] = [];
  const text = options.text ?? "A😀B😀C";
  let backend: AddonBackend | null = null;
  backend = createAddonBackend((outgoing) => {
    requests.push(outgoing);
    const id = outgoing.id;
    const cmd = outgoing.cmd;
    const args = isRecord(outgoing.args) ? outgoing.args : {};
    if (typeof id !== "number" || typeof cmd !== "string" || backend === null) {
      throw new Error("C11 test backend: invalid outgoing request");
    }
    const tabId = typeof args.tabId === "number" ? args.tabId : 99;
    const tab: TabInfo = { tabId, url: "https://example.invalid/", title: "C11", active: true };
    let result: Record<string, unknown>;
    if (cmd === "tabs/read") {
      result = { tab, text, ...(options.via === undefined ? {} : { via: options.via }) };
    } else if (cmd === "net/fetch") {
      result = { status: 200, ok: true, contentType: "text/plain", body: text };
    } else if (cmd === "page/fetch") {
      result = {
        tab,
        url: args.url,
        method: args.method,
        responseUrl: args.url,
        status: 200,
        ok: true,
        contentType: "text/plain",
        body: text,
      };
    } else if (cmd === "storage/get") {
      result = {
        tab,
        key: args.key,
        area: args.area,
        ...(args.area === "indexeddb" ? { database: args.database, store: args.store } : {}),
        value: text,
        exists: true,
        truncated: false,
      };
    } else if (cmd === "tabs/open") {
      result = { tab: { ...tab, url: typeof args.url === "string" ? args.url : tab.url } };
    } else if (cmd === "tabs/list") {
      result = { tabs: [tab] };
    } else {
      throw new Error(`C11 test backend: unexpected cmd ${cmd}`);
    }
    if (options.override != null) result = options.override(cmd, args, result);
    backend.onMessage({ t: "resp", id, ok: true, result });
  });
  if (backend === null) throw new Error("C11 test backend: initialization failed");
  backend.onMessage({
    t: "capabilities",
    dataCollection: ["personallyIdentifyingInfo", "authenticationInfo"],
    storageAreas: ["local", "session", "cookie", "indexeddb"],
  });
  const auditPath = join(home, "audit.jsonl");
  const deps: ToolDeps = {
    config: testConfig(home, options.config),
    audit: createAudit(auditPath, () => "2026-12-20T00:00:00.000Z"),
    backend,
    now: () => 0,
  };
  return { backend, deps, requests, auditPath };
};

const loadBackground = (text: string) => {
  const listener = () => {};
  const browserTab = { id: 7, url: "https://example.invalid/", title: "C11", active: true, status: "complete" };
  const fetchCalls: Record<string, unknown>[] = [];
  const context: Record<string, unknown> = {
    console,
    URL,
    location: new URL(browserTab.url),
    setTimeout,
    clearTimeout,
    setImmediate,
    document: { body: { innerText: text }, cookie: "" },
    window: {
      localStorage: { getItem: () => text },
      sessionStorage: { getItem: () => text },
    },
    fetch: async (url: string, options: Record<string, unknown>) => {
      fetchCalls.push({ url, options });
      return {
        url,
        status: 200,
        ok: true,
        headers: { get: () => "text/plain" },
        text: async () => text,
      };
    },
    browser: {
      permissions: {
        getAll: async () => ({ data_collection: ["authenticationInfo", "personallyIdentifyingInfo"] }),
        contains: async () => true,
        onAdded: { addListener: listener },
        onRemoved: { addListener: listener },
      },
      storage: {
        local: {
          get: async (keys: unknown) => {
            const out: Record<string, unknown> = {};
            for (const key of Array.isArray(keys) ? keys : []) {
              if (typeof key === "string" && key.startsWith("rinkaStorageArea.")) out[key] = true;
            }
            return out;
          },
          set: async () => {},
        },
        onChanged: { addListener: listener },
      },
      runtime: { onMessage: { addListener: listener } },
      action: { onClicked: { addListener: listener }, setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
      tabs: {
        onRemoved: { addListener: listener },
        query: async () => [browserTab],
        get: async () => browserTab,
      },
      scripting: {
        executeScript: async (request: Record<string, unknown>) => {
          const fn = request.func;
          const args = Array.isArray(request.args) ? request.args : [];
          if (typeof fn !== "function") throw new Error("test internal: func expected");
          return [{ result: await fn(...args) }];
        },
      },
    },
  };
  for (const name of ["guards.js", "errors.js", "capabilities.js", "background.js"]) {
    runInNewContext(readFileSync(join(ROOT, "extension", name), "utf8"), context);
  }
  runInNewContext("openedTabs.add(7); openedTabOrigins.set(7, \"https://example.invalid\");", context);
  return { context, fetchCalls };
};

test("C11 config: RINKA_SLICE_CHARSは既定100000・1〜1000000を厳格検査する", (t) => {
  const home = tempDir("config");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const token = "x".repeat(40);
  assert.equal(validateEnvironment({ RINKA_TOKEN: token }, home).sliceChars, 100000);
  assert.equal(validateEnvironment({ RINKA_TOKEN: token, RINKA_SLICE_CHARS: "" }, home).sliceChars, 100000);
  assert.equal(validateEnvironment({ RINKA_TOKEN: token, RINKA_SLICE_CHARS: "1" }, home).sliceChars, 1);
  assert.equal(validateEnvironment({ RINKA_TOKEN: token, RINKA_SLICE_CHARS: "1000000" }, home).sliceChars, 1000000);
  for (const raw of ["0", "-1", "1.5", "1000001", "abc"]) {
    assert.throws(() => validateEnvironment({ RINKA_TOKEN: token, RINKA_SLICE_CHARS: raw }, home), /RINKA_SLICE_CHARS/);
  }
});

test("C11 validation: 4工具のschemaとoffset/limit・既定値・明示pagingを検査する", (t) => {
  const home = tempDir("validation");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = testConfig(home);
  assert.deepEqual(validateToolArgs("read_tab", { tabId: 7 }, config), {
    tool: "read_tab", tabId: 7, page: { offset: 0, limit: 100000, explicit: false },
  });
  assert.deepEqual(validateToolArgs("read_tab", { tabId: 7, offset: 2 }, config), {
    tool: "read_tab", tabId: 7, page: { offset: 2, limit: 100000, explicit: true },
  });
  assert.deepEqual(validateToolArgs("fetch_url", { url: "https://example.invalid/", limit: 3 }, config), {
    tool: "fetch_url", url: "https://example.invalid/", method: "GET", headers: [],
    page: { offset: 0, limit: 3, explicit: true },
  });
  assert.deepEqual(validateToolArgs("fetch_page", { tabId: 7, url: "https://example.invalid/", offset: 1, limit: 2 }, config), {
    tool: "fetch_page", tabId: 7, url: "https://example.invalid/", method: "GET",
    page: { offset: 1, limit: 2, explicit: true },
  });
  assert.deepEqual(validateToolArgs("read_storage", { tabId: 7, key: "token", limit: 4 }, config), {
    tool: "read_storage", tabId: 7, key: "token", area: "local",
    page: { offset: 0, limit: 4, explicit: true },
  });
  for (const name of ["read_tab", "fetch_url", "fetch_page", "read_storage"]) {
    const def = TOOLS.find((tool) => tool.name === name);
    assert.ok(def !== undefined, `${name}がない`);
    const properties = expectRecord(def.inputSchema.properties, `${name} properties`);
    assert.ok(isRecord(properties.offset) && isRecord(properties.limit), `${name}のpaging schemaがない`);
  }
  for (const args of [
    { tabId: 7, offset: -1 }, { tabId: 7, offset: 1.5 },
    { tabId: 7, offset: Number.MAX_SAFE_INTEGER + 1 }, { tabId: 7, limit: 0 },
    { tabId: 7, limit: 1.5 }, { tabId: 7, limit: 100001 },
  ]) {
    assert.throws(() => validateToolArgs("read_tab", args, config), /offset|limit/);
  }
  assert.throws(() => validateToolArgs("read_tab", { tabId: 7, limit: 6 }, testConfig(home, { sliceChars: 5 })), /limit/);
});

test("C11 read_tab: code point境界・default overflow・明示page・非超過shapeを保つ", async (t) => {
  const home = tempDir("read-tab");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const long = "a".repeat(99999) + "😀Z";
  const { deps, requests, auditPath } = createHarness(home, { text: long });
  const first = await callTool("read_tab", { tabId: 7 }, deps);
  const firstText = unwrap(first.content);
  assert.equal(Array.from(firstText).length, 100000);
  assert.ok(firstText.endsWith("😀"), "surrogate pairを分断しない");
  assert.equal(first.truncated, true);
  assert.equal(first.nextOffset, 100000);
  const second = await callTool("read_tab", { tabId: 7, offset: 100000, limit: 1 }, deps);
  assert.equal(unwrap(second.content), "Z");
  assert.equal(second.truncated, false);
  assert.equal(second.nextOffset, null);
  const firstRequest = expectRecord(requests[0], "first request");
  assert.deepEqual(firstRequest.args, { tabId: 7, offset: 0, limit: 100000 });
  const smallHome = tempDir("read-tab-small");
  t.after(() => rmSync(smallHome, { recursive: true, force: true }));
  const small = createHarness(smallHome, { text: "small" });
  const ordinary = await callTool("read_tab", { tabId: 7 }, small.deps);
  assert.equal("truncated" in ordinary, false);
  assert.equal("nextOffset" in ordinary, false);
  assert.ok(!auditText(auditPath).includes(long));
});

test("C11 four tools: offset/limitをbackendへ転送し、本文と監査境界を分ける", async (t) => {
  const home = tempDir("four-tools");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { deps, requests, auditPath } = createHarness(home);
  const fetched = await callTool("fetch_url", { url: "https://example.invalid/", offset: 1, limit: 2 }, deps);
  assert.equal(unwrap(fetched.body), "😀B");
  assert.equal(fetched.truncated, true);
  assert.equal(fetched.nextOffset, 3);
  const page = await callTool("fetch_page", { tabId: 7, url: "https://example.invalid/", offset: 1, limit: 2 }, deps);
  assert.equal(unwrap(page.body), "😀B");
  assert.equal(page.truncated, true);
  assert.equal(page.nextOffset, 3);
  const storage = await callTool("read_storage", { tabId: 7, key: "token", area: "local", offset: 1, limit: 2 }, deps);
  assert.equal(unwrap(storage.value), "😀B");
  assert.equal(storage.truncated, true);
  assert.equal(storage.nextOffset, 3);
  for (const request of requests) {
    const args = expectRecord(expectRecord(request, "request").args, "request args");
    assert.equal(args.offset, 1);
    assert.equal(args.limit, 2);
  }
  const ordinary = await callTool("read_storage", { tabId: 7, key: "token", area: "local" }, deps);
  assert.deepEqual(Object.keys(ordinary).sort(), ["exists", "key", "tab", "truncated", "value"]);
  assert.equal(ordinary.truncated, false);
  const audit = auditText(auditPath);
  assert.ok(!audit.includes("A😀B😀C") && !audit.includes("😀B"));
  assert.ok(!audit.includes("\"offset\"") && !audit.includes("\"limit\""), "受付監査へpaging引数を追加しない");
});

test("C11 byte defense: UTF-8切断後の実code pointからtruncated/nextOffsetを再計算する", async (t) => {
  const home = tempDir("byte-cap");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { deps } = createHarness(home, { config: { readMaxBytes: 5 } });
  const tab = await callTool("read_tab", { tabId: 7 }, deps);
  assert.equal(unwrap(tab.content), "A😀");
  assert.equal(tab.truncated, true);
  assert.equal(tab.nextOffset, 2);
  const storage = await callTool("read_storage", { tabId: 7, key: "token", offset: 0, limit: 4 }, deps);
  assert.equal(unwrap(storage.value), "A😀");
  assert.equal(storage.truncated, true);
  assert.equal(storage.nextOffset, 2);
  const exactHome = tempDir("byte-exact");
  t.after(() => rmSync(exactHome, { recursive: true, force: true }));
  const exact = createHarness(exactHome, { config: { readMaxBytes: 10 } });
  const exactPage = await callTool("fetch_url", { url: "https://example.invalid/", offset: 0, limit: 4 }, exact.deps);
  assert.equal(unwrap(exactPage.body), "A😀B😀");
  assert.equal(exactPage.truncated, true);
  assert.equal(exactPage.nextOffset, 4);
  const last = await callTool("fetch_url", { url: "https://example.invalid/", offset: 4, limit: 1 }, exact.deps);
  assert.equal(unwrap(last.body), "C");
  assert.equal(last.truncated, false);
  assert.equal(last.nextOffset, null);
});

test("C11 backend: addon page metadataのoffset/total/window長・truncated・nextOffsetをfail-closedで照合する", async () => {
  const sent: Record<string, unknown>[] = [];
  const backend = createAddonBackend((value) => { sent.push(value); });
  const tab: TabInfo = { tabId: 7, url: "https://example.invalid/", title: "C11", active: true };
  const page: PageRequest = { offset: 1, limit: 2, explicit: true };
  const pending = Promise.resolve(backend.readTab(7, page));
  const request = expectRecord(sent[0], "paged request");
  assert.deepEqual(request.args, { tabId: 7, offset: 1, limit: 2 });
  const id = request.id;
  if (typeof id !== "number") throw new Error("test internal: id expected");
  const validPage = { offset: 1, total: 5, truncated: true, nextOffset: 3 };
  backend.onMessage({ t: "resp", id, ok: true, result: { tab, text: "😀B", page: validPage } });
  assert.deepEqual((await pending).page, validPage);
  const invalid = [
    { tab, text: "😀B", page: { ...validPage, offset: 0 } },
    { tab, text: "😀B", page: { ...validPage, total: 2 } },
    { tab, text: "😀", page: validPage },
    { tab, text: "😀B", page: { ...validPage, truncated: false } },
    { tab, text: "😀B", page: { ...validPage, nextOffset: null } },
  ];
  for (const result of invalid) {
    const next = Promise.resolve(backend.readTab(7, page));
    const current = expectRecord(sent[sent.length - 1], "invalid request");
    const currentId = current.id;
    if (typeof currentId !== "number") throw new Error("test internal: id expected");
    backend.onMessage({ t: "resp", id: currentId, ok: true, result });
    await assert.rejects(next, /fail-closed/);
  }
});

test("C11 backend compatibility: paging省略のdirect callは旧request/response shapeを変えない", async () => {
  const sent: Record<string, unknown>[] = [];
  const backend = createAddonBackend((value) => { sent.push(value); });
  const tab: TabInfo = { tabId: 7, url: "https://example.invalid/", title: "C11", active: true };
  const read = Promise.resolve(backend.readTab(7));
  assert.deepEqual(expectRecord(sent[0], "old read request").args, { tabId: 7 });
  backend.onMessage({ t: "resp", id: 1, ok: true, result: { tab, text: "full" } });
  assert.deepEqual(await read, { tab, text: "full" });

  const fetch = Promise.resolve(backend.fetchUrl("https://example.invalid/", "GET", []));
  assert.deepEqual(expectRecord(sent[1], "old fetch request").args, {
    url: "https://example.invalid/", method: "GET", headers: [],
  });
  backend.onMessage({ t: "resp", id: 2, ok: true, result: { status: 200, ok: true, contentType: "", body: "full" } });
  assert.deepEqual(await fetch, { status: 200, ok: true, contentType: "", body: "full" });

  const storage = Promise.resolve(backend.readStorage(7, "token", "local"));
  assert.deepEqual(expectRecord(sent[2], "old storage request").args, { tabId: 7, key: "token", area: "local" });
  backend.onMessage({ t: "resp", id: 3, ok: true, result: { tab, key: "token", area: "local", value: "full", exists: true, truncated: false } });
  assert.deepEqual(await storage, { tab, value: "full", exists: true, truncated: false });
});

test("C11 background: requirePaging/pageWindowとtabs/read・net/fetch・storageFunc・fetchPageFuncをcode pointでsliceする", async () => {
  const { context } = loadBackground("A😀B😀C");
  const paging = expectRecord(callApi(context, "requirePaging", [{ offset: 1, limit: 2 }]), "paging");
  assert.equal(paging.offset, 1);
  assert.equal(paging.limit, 2);
  assert.equal(paging.explicit, true);
  const window = expectRecord(callApi(context, "pageWindow", ["A😀B😀C", paging]), "page window");
  assert.equal(window.text, "😀B");
  assert.deepEqual(plain(window.page), { offset: 1, total: 5, truncated: true, nextOffset: 3 });
  for (const args of [{ offset: -1 }, { offset: 1.5 }, { limit: 0 }, { limit: 1000001 }]) {
    assert.throws(() => callApi(context, "requirePaging", [args]), /offset|limit/);
  }
  const tab = expectRecord(await Promise.resolve(callApi(context, "handleReq", [{ cmd: "tabs/read", args: { tabId: 7, offset: 1, limit: 2 } }])), "tabs/read");
  assert.equal(tab.text, "😀B");
  assert.deepEqual(plain(tab.page), { offset: 1, total: 5, truncated: true, nextOffset: 3 });
  const fetched = expectRecord(await Promise.resolve(callApi(context, "handleReq", [{ cmd: "net/fetch", args: { url: "https://example.invalid/", method: "GET", headers: [], offset: 1, limit: 2 } }])), "net/fetch");
  assert.equal(fetched.body, "😀B");
  assert.deepEqual(plain(fetched.page), { offset: 1, total: 5, truncated: true, nextOffset: 3 });
  const storage = expectRecord(await Promise.resolve(callApi(context, "storageFunc", ["token", "local", paging])), "storageFunc");
  assert.equal(storage.value, "😀B");
  assert.equal(storage.truncated, true);
  assert.deepEqual(plain(storage.page), { offset: 1, total: 5, truncated: true, nextOffset: 3 });
  const page = expectRecord(await Promise.resolve(callApi(context, "fetchPageFunc", ["https://example.invalid/", "GET", "https://example.invalid", paging])), "fetchPageFunc");
  const value = expectRecord(page.value, "fetch page value");
  assert.equal(value.body, "😀B");
  assert.deepEqual(plain(value.page), { offset: 1, total: 5, truncated: true, nextOffset: 3 });
});

test("C11 IndexedDB: optional pagingも直接openCursorの1値だけへ適用する", async () => {
  const { context } = loadBackground("A😀B😀C");
  const db = {
    objectStoreNames: { contains: () => true },
    transaction: () => ({
      objectStore: () => ({
        openCursor: () => {
          const request: Record<string, unknown> = {};
          setImmediate(() => {
            const onsuccess = request.onsuccess;
            if (typeof onsuccess === "function") {
              onsuccess({ target: { result: { value: "A😀B😀C" } } });
            }
          });
          return request;
        },
      }),
    }),
    close: () => {},
  };
  context.indexedDB = {
    databases: async () => [{ name: "db" }],
    open: () => {
      const request: Record<string, unknown> = {};
      setImmediate(() => {
        const onsuccess = request.onsuccess;
        if (typeof onsuccess === "function") onsuccess({ target: { result: db } });
      });
      return request;
    },
  };
  const result = expectRecord(await Promise.resolve(callApi(context, "indexedDbStorageFunc", [
    "token", "db", "store", { offset: 1, limit: 2, explicit: true },
  ])), "indexeddb");
  assert.equal(result.ok, true, String(result.error));
  assert.equal(result.value, "😀B");
  assert.equal(result.truncated, true);
  assert.deepEqual(plain(result.page), { offset: 1, total: 5, truncated: true, nextOffset: 3 });
});

test("C11 macro: dryRunはpagingを静的検査し、受付監査とbrowser backendへ本文を渡さない", async (t) => {
  const home = tempDir("macro");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { deps, requests, auditPath } = createHarness(home, { text: "macro-secret-😀" });
  const steps = [
    { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
    { call: "read_tab", tab: "t1", args: { offset: 1, limit: 2 } },
  ];
  const result = await callTool("run_macro", { steps, dryRun: true }, deps);
  assert.equal(result.dryRun, true);
  assert.equal(result.ok, true);
  assert.equal(requests.length, 0);
  await assert.rejects(callTool("run_macro", {
    steps: [steps[0], { call: "read_tab", tab: "t1", args: { limit: 0 } }], dryRun: true,
  }, deps), /limit/);
  const entries = auditText(auditPath).trim().split("\n").filter(Boolean).map((line) => expectRecord(JSON.parse(line), "audit entry"));
  const acceptance = entries.find((entry) => entry.tool === "run_macro");
  assert.ok(acceptance !== undefined);
  assert.deepEqual(acceptance.args, { name: "", steps: 2, dryRun: 1 });
  assert.ok(!auditText(auditPath).includes("macro-secret") && !auditText(auditPath).includes("offset"));
});
