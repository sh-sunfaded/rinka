/** C4 read_storage: document.cookie の1件読み取り・独立同意・厳格なparserと監査非漏洩を固定する。 */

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
const tmp = mkdtempSync(join(tmpdir(), "rinka-c4-test-"));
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

const grantAreas = (backend: ReturnType<typeof createAddonBackend>, areas: unknown): void => {
  backend.onMessage({ t: "capabilities", dataCollection: [], storageAreas: areas });
};

const loadCapabilities = (): Record<string, unknown> => {
  const source = readFileSync(join(ROOT, "extension", "capabilities.js"), "utf8");
  return record(new Function(`${source}\nreturn globalThis.rinkaCapabilities;`)());
};

const loadBackground = () => {
  let granted: string[] = [];
  let dataCollection: string[] = [];
  let cookieJar = "";
  let cookieReads = 0;
  let resultMutator: ((value: Record<string, unknown>) => Record<string, unknown>) | null = null;
  let storageGet: (keys: unknown) => Promise<Record<string, unknown>> = async (keys) => {
    const out: Record<string, unknown> = {};
    for (const key of Array.isArray(keys) ? keys : []) {
      if (key === "rinkaStorageArea.local") out[key] = granted.includes("local");
      if (key === "rinkaStorageArea.session") out[key] = granted.includes("session");
      if (key === "rinkaStorageArea.cookie") out[key] = granted.includes("cookie");
    }
    return out;
  };
  const calls = { script: 0 };
  const worlds: unknown[] = [];
  const storageReads: string[] = [];
  const listener = () => {};
  const browserTab = { id: 7, url: tab.url, title: tab.title, active: true, status: "complete" };
  const storage = (area: string, values: Record<string, string>) => ({
    getItem: (key: string) => {
      storageReads.push(`${area}:${key}`);
      return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null;
    },
  });
  const context: Record<string, unknown> = {
    console,
    URL,
    location: new URL(tab.url),
    setTimeout,
    clearTimeout,
    document: {
      get cookie() {
        cookieReads += 1;
        return cookieJar;
      },
    },
    window: {
      localStorage: storage("local", { token: "local-secret" }),
      sessionStorage: storage("session", { token: "session-secret" }),
    },
    browser: {
      permissions: {
        getAll: async () => ({ data_collection: dataCollection }),
        contains: async () => true,
        onAdded: { addListener: listener },
        onRemoved: { addListener: listener },
      },
      storage: {
        local: {
          get: (keys: unknown) => storageGet(keys),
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
          calls.script += 1;
          worlds.push(request.world);
          const fn = request.func;
          const args = Array.isArray(request.args) ? request.args : [];
          if (typeof fn !== "function") throw new Error("test internal: func expected");
          const raw = await fn(...args);
          const result = resultMutator === null ? raw : resultMutator(record(raw));
          return [{ result }];
        },
      },
    },
  };
  for (const name of ["guards.js", "errors.js", "capabilities.js", "background.js"]) {
    runInNewContext(readFileSync(join(ROOT, "extension", name), "utf8"), context);
  }
  return {
    context,
    calls,
    worlds,
    storageReads,
    getCookieReads: () => cookieReads,
    setCookie: (value: string) => { cookieJar = value; },
    setGranted: (value: string[]) => { granted = value; },
    setDataCollection: (value: string[]) => { dataCollection = value; },
    setResultMutator: (value: ((input: Record<string, unknown>) => Record<string, unknown>) | null) => { resultMutator = value; },
    setStorageGet: (value: (keys: unknown) => Promise<Record<string, unknown>>) => { storageGet = value; },
  };
};

const storageResult = (area = "cookie") => ({
  tab: { ...tab },
  key: "token",
  area,
  value: area === "cookie" ? "raw%20value==" : `${area}-secret`,
  exists: true,
  truncated: false,
});

test("C4 addon capabilities: cookieはlocal/sessionから独立した既定OFFで、booleanだけを保存する", async () => {
  const capabilities = loadCapabilities();
  assert.deepEqual(record(capabilities).STORAGE_AREAS, ["local", "session", "cookie", "indexeddb"]);
  assert.equal(record(capabilities).STORAGE_KEYS && record(record(capabilities).STORAGE_KEYS).cookie, "rinkaStorageArea.cookie");
  assert.deepEqual(api(capabilities, "normalizeStorageAreas")(["cookie", "cookie", "unknown", "local"]), ["cookie", "local"]);
  assert.deepEqual(api(capabilities, "normalizeStorageAreas")("cookie"), []);
  assert.throws(() => api(capabilities, "requireStorageArea")([], "cookie"), /cookie/);

  const data: Record<string, unknown> = {};
  const writes: Record<string, unknown>[] = [];
  const storage = {
    local: {
      get: async (keys: string[]) => Object.fromEntries(keys.filter((key) => key in data).map((key) => [key, data[key]])),
      set: async (update: Record<string, unknown>) => {
        writes.push({ ...update });
        Object.assign(data, update);
      },
    },
  };
  assert.deepEqual(await api(capabilities, "readStorageAreas")(storage), []);
  await api(capabilities, "setStorageArea")(storage, "local", true);
  assert.deepEqual(await api(capabilities, "readStorageAreas")(storage), ["local"]);
  await api(capabilities, "setStorageArea")(storage, "cookie", true);
  assert.deepEqual(await api(capabilities, "readStorageAreas")(storage), ["local", "cookie"]);
  await api(capabilities, "setStorageArea")(storage, "session", true);
  assert.deepEqual(await api(capabilities, "readStorageAreas")(storage), ["local", "session", "cookie"]);
  await api(capabilities, "setStorageArea")(storage, "cookie", false);
  assert.deepEqual(await api(capabilities, "readStorageAreas")(storage), ["local", "session"]);
  assert.ok(writes.every((write) => Object.keys(write).length === 1 && typeof Object.values(write)[0] === "boolean"));
  assert.deepEqual(Object.keys(data).sort(), ["rinkaStorageArea.cookie", "rinkaStorageArea.local", "rinkaStorageArea.session"]);
});

test("C4 host read_storage: cookie同意をbackend・監査より先に強制し、keyとmacro実stepも検査する", async () => {
  const capabilities = await import("../native-host/src/capabilities.ts");
  const backend = createAddonBackend(() => { throw new Error("unexpected native request"); });
  assert.throws(() => api(capabilities, "requireStorageArea")(backend, "cookie"), /cookie/);
  const seen: { tabId: number; key: string; area: string }[] = [];
  record(backend).readStorage = async (tabId: number, key: string, area: string) => {
    seen.push({ tabId, key, area });
    return { tab: { ...tab, tabId }, value: "raw%20value==", exists: true, truncated: false };
  };
  record(backend).openTab = async (url: string) => ({ tab: { ...tab, tabId: 7, url } });
  record(backend).listTabs = async () => ({ tabs: [{ ...tab }] });
  backend.onMessage({ t: "mode", v: "write" });
  const d = deps(backend, "host");
  const auditPath = join(tmp, "host.jsonl");
  const args = { tabId: 7, key: "token", area: "cookie" };
  await assert.rejects(callTool("read_storage", args, d), /cookie/);
  assert.equal(seen.length, 0, "consent must be enforced before backend");
  assert.equal(readFileSync(auditPath, "utf8"), "", "consent must be enforced before audit");

  grantAreas(backend, ["cookie", "cookie", "unknown"]);
  assert.deepEqual(api(backend, "getStorageAreas")(), ["cookie"]);
  const result = await callTool("read_storage", args, d);
  assert.deepEqual(Object.keys(result).sort(), ["exists", "key", "tab", "truncated", "value"]);
  assert.equal(result.key, "token");
  assert.match(String(result.value), /raw%20value==/);
  assert.deepEqual(seen, [{ tabId: 7, key: "token", area: "cookie" }]);

  for (const invalid of [
    { ...args, key: "" },
    { ...args, key: "x".repeat(201) },
    { ...args, key: "bad name" },
    { ...args, key: "bad;name" },
    { ...args, key: "bad=name" },
    { ...args, key: "é" },
    { ...args, area: "indexeddb" },
    { ...args, extra: true },
  ]) {
    await assert.rejects(callTool("read_storage", invalid, d));
  }
  assert.equal(seen.length, 1, "invalid args must not reach backend");
  const audit = readFileSync(auditPath, "utf8");
  assert.ok(audit.includes('"area":"cookie"'));
  assert.ok(!audit.includes("raw%20value=="), "cookie value must not reach audit");

  const dryBackend = createAddonBackend(() => { throw new Error("unexpected native request"); });
  const dry = await callTool("run_macro", { steps: [
    { call: "open_tab", tab: "t1", args: { url: tab.url } },
    { call: "read_storage", tab: "t1", args: { key: "token", area: "cookie" } },
  ] }, deps(dryBackend, "dry"));
  assert.equal(dry.dryRun, true, "macro dryRun needs no cookie consent");

  const realBackend = createAddonBackend(() => { throw new Error("unexpected native request"); });
  let realReads = 0;
  record(realBackend).openTab = async (url: string) => ({ tab: { ...tab, tabId: 7, url } });
  record(realBackend).readStorage = async () => {
    realReads += 1;
    return { tab: { ...tab }, value: "secret", exists: true, truncated: false };
  };
  record(realBackend).listTabs = async () => ({ tabs: [{ ...tab }] });
  realBackend.onMessage({ t: "mode", v: "write" });
  const realDeps = deps(realBackend, "real");
  const steps = [
    { call: "open_tab", tab: "t1", args: { url: tab.url } },
    { call: "read_storage", tab: "t1", args: { key: "token", area: "cookie" } },
  ];
  const denied = await callTool("run_macro", { dryRun: false, steps }, realDeps);
  assert.equal(denied.ok, false);
  assert.equal(denied.failedStep, 1);
  assert.match(String(record(denied.steps && Array.isArray(denied.steps) ? denied.steps[1] : {}).error), /cookie/);
  assert.equal(realReads, 0, "real macro step must enforce cookie consent");
  grantAreas(realBackend, ["cookie"]);
  const allowed = await callTool("run_macro", { dryRun: false, steps }, realDeps);
  assert.equal(allowed.ok, true);
  assert.equal(realReads, 1);
  assert.equal(TOOLS.length, 27);
});

test("C4 backend: cookieのstorage/getと応答を厳格検査し、area名を正しくerrorへ出す", async (t) => {
  const sent: Record<string, unknown>[] = [];
  const backend = createAddonBackend((value) => { sent.push(record(value)); });
  const readStorage = api(backend, "readStorage");
  const ok = Promise.resolve(readStorage(7, "token", "cookie"));
  const request = record(sent[0]);
  assert.equal(request.cmd, "storage/get");
  assert.deepEqual(request.args, { tabId: 7, key: "token", area: "cookie" });
  const id = request.id;
  if (typeof id !== "number") throw new Error("test internal: id expected");
  backend.onMessage({ t: "resp", id, ok: true, result: storageResult("cookie") });
  assert.deepEqual(await ok, { tab: { ...tab }, value: "raw%20value==", exists: true, truncated: false });

  const invalid: Record<string, unknown>[] = [
    { ...storageResult(), tab: { ...tab, tabId: 8 } },
    { ...storageResult(), key: "other" },
    { ...storageResult(), area: "local" },
    { ...storageResult(), value: 42 },
    { ...storageResult(), exists: "true" },
    { ...storageResult(), truncated: undefined },
    { ...storageResult(), exists: false, value: "secret", truncated: false },
    { ...storageResult(), exists: false, value: null, truncated: true },
    { ...storageResult(), exists: true, value: null },
  ];
  for (const result of invalid) {
    const pending = Promise.resolve(readStorage(7, "token", "cookie"));
    const current = record(sent[sent.length - 1]);
    const currentId = current.id;
    if (typeof currentId !== "number") throw new Error("test internal: id expected");
    backend.onMessage({ t: "resp", id: currentId, ok: true, result });
    await assert.rejects(pending, /fail-closed/);
  }

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const malformed = Promise.resolve(readStorage(7, "token", "cookie"));
  t.mock.timers.tick(15000);
  await assert.rejects(malformed, (error: unknown) => {
    assert.equal(record(error).code, "NATIVE_HOST_UNAVAILABLE");
    assert.match(String(record(error).rawCause), /fail-closed（cookieを取得できません）/);
    return true;
  });
  t.mock.timers.reset();
});

test("C4 background: document.cookieをMAIN worldで解析し、raw value・空・不存在・100k字sliceを返す", async () => {
  const env = loadBackground();
  env.setGranted(["cookie"]);
  const handle = api(env.context, "handleReq");
  const readCookie = (key: string) => Promise.resolve(handle({ cmd: "storage/get", args: { tabId: 7, key, area: "cookie" } }));

  env.setCookie(" \ttoken=raw%20value==; Token=upper; empty=; other =untouched");
  const raw = record(await readCookie("token"));
  assert.equal(raw.area, "cookie");
  assert.equal(raw.value, "raw%20value==");
  assert.equal(raw.exists, true);
  assert.equal(raw.truncated, false);
  assert.equal(record(await readCookie("Token")).value, "upper", "cookie names are case-sensitive");
  const empty = record(await readCookie("empty"));
  assert.equal(empty.exists, true);
  assert.equal(empty.value, "");
  const absent = record(await readCookie("absent"));
  assert.equal(absent.exists, false);
  assert.equal(absent.value, null);
  assert.equal(absent.truncated, false);

  env.setCookie("token= raw value ");
  assert.equal(record(await readCookie("token")).value, " raw value ", "value whitespace is preserved");
  env.setCookie("token=" + "x".repeat(100001));
  const truncated = record(await readCookie("token"));
  assert.equal(truncated.truncated, true);
  assert.equal(String(truncated.value).length, 100000);
  assert.ok(env.worlds.every((world) => world === "MAIN"));
  assert.ok(env.getCookieReads() >= 6);

  const before = env.calls.script;
  env.setGranted([]);
  await assert.rejects(readCookie("token"), /cookie/);
  assert.equal(env.calls.script, before, "revoked cookie consent must stop before MAIN-world execution");
  await assert.rejects(Promise.resolve(handle({ cmd: "storage/get", args: { tabId: 7, key: "token", area: "local" } })), /localStorage/);
  assert.equal(env.calls.script, before, "cookie consent must not enable localStorage");
});

test("C4 background: 重複・値なし要素・不正nameをfail-closedで拒否し、cookies APIへ逃げない", async () => {
  const env = loadBackground();
  env.setGranted(["cookie"]);
  const handle = api(env.context, "handleReq");
  const readCookie = (key: string) => Promise.resolve(handle({ cmd: "storage/get", args: { tabId: 7, key, area: "cookie" } }));

  env.setCookie("token=one; token=two");
  await assert.rejects(readCookie("token"), /重複/);
  env.setCookie("other=x; token");
  await assert.rejects(readCookie("token"), /=|値/);
  env.setCookie("other; token=ok");
  assert.equal(record(await readCookie("token")).value, "ok", "valueless nonmatching elements are irrelevant");
  env.setCookie("token=lower; Token=upper");
  assert.equal(record(await readCookie("token")).value, "lower", "case variants are not duplicates");

  const before = env.calls.script;
  for (const key of ["bad name", "bad;name", "bad=name", "é", "x".repeat(201)]) {
    await assert.rejects(readCookie(key));
  }
  await assert.rejects(Promise.resolve(handle({ cmd: "storage/get", args: { tabId: 7, key: "token", area: "indexeddb" } })));
  await assert.rejects(Promise.resolve(handle({ cmd: "storage/get", args: { tabId: 7, key: "token", area: "cookie", extra: true } })));
  assert.equal(env.calls.script, before, "invalid names and args must not reach in-page execution");

  const source = String(api(env.context, "storageFunc"));
  assert.ok(source.includes("document.cookie"));
  assert.ok(!source.includes("fetch(") && !source.includes("eval(") && !source.includes("Function("));
  const background = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.ok(!background.includes("browser.cookies") && !background.includes("cookies.getAll") && !background.includes("cookies.get("));

  const racing = loadBackground();
  racing.setGranted(["cookie"]);
  const racingHandle = api(racing.context, "handleReq");
  const request = { cmd: "storage/get", args: { tabId: 7, key: "token", area: "cookie" } };
  const resolvers: ((value: Record<string, unknown>) => void)[] = [];
  racing.setStorageGet(() => new Promise<Record<string, unknown>>((resolve) => { resolvers.push(resolve); }));
  const first = Promise.resolve(racingHandle(request)).then(() => null, (error: unknown) => error);
  while (resolvers.length < 1) await Promise.resolve();
  const second = Promise.resolve(racingHandle(request));
  while (resolvers.length < 2) await Promise.resolve();
  resolvers[1]({ "rinkaStorageArea.cookie": true });
  racing.setCookie("token=new");
  await second;
  assert.equal(racing.calls.script, 1);
  resolvers[0]({});
  const staleError = await first;
  assert.match(String(staleError), /更新中/);
  assert.equal(racing.calls.script, 1, "stale consent read must not reach cookie parsing");
});
