/** C5 read_storage: IndexedDBの1件読み取り・独立同意・readonly cursor・closeと監査非漏洩を固定する。 */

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
const tmp = mkdtempSync(join(tmpdir(), "rinka-c5-test-"));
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
  audit: createAudit(join(tmp, `${name}.jsonl`), () => "2026-12-20T00:00:00.000Z"),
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

type FakeDb = {
  name: string;
  stores: Record<string, Record<string, unknown>>;
};

type FakeIdb = {
  api: Record<string, unknown>;
  opens: { name: string; argc: number }[];
  transactions: { db: string; store: string; mode: string }[];
  cursors: { db: string; store: string; args: unknown[] }[];
  closes: string[];
  aborts: string[];
  setDatabases: (value: unknown) => void;
  setForceUpgrade: (value: boolean) => void;
  setOpenError: (value: boolean) => void;
  setCursorError: (value: boolean) => void;
  setTransactionAbort: (value: boolean) => void;
  setCloseError: (value: boolean) => void;
};

const fakeIndexedDb = (dbs: FakeDb[]): FakeIdb => {
  let databaseList: unknown = dbs.map((db) => ({ name: db.name, version: 1 }));
  let forceUpgrade = false;
  let openError = false;
  let cursorError = false;
  let transactionAbort = false;
  let closeError = false;
  const opens: { name: string; argc: number }[] = [];
  const transactions: { db: string; store: string; mode: string }[] = [];
  const cursors: { db: string; store: string; args: unknown[] }[] = [];
  const closes: string[] = [];
  const aborts: string[] = [];

  const makeDb = (source: FakeDb): Record<string, unknown> => {
    const db: Record<string, unknown> = {
      name: source.name,
      objectStoreNames: {
        contains: (store: string) => Object.prototype.hasOwnProperty.call(source.stores, store),
      },
      close: () => {
        closes.push(source.name);
        if (closeError) throw new Error("close failed");
      },
      transaction: (store: string, mode: string) => {
        transactions.push({ db: source.name, store, mode });
        const tx: Record<string, unknown> = {
          abort: () => {
            aborts.push(source.name);
            const handler = tx.onabort;
            if (typeof handler === "function") queueMicrotask(() => handler({ target: tx }));
          },
        };
        tx.objectStore = (name: string) => ({
          openCursor: (...args: unknown[]) => {
            cursors.push({ db: source.name, store: name, args });
            const request: Record<string, unknown> = {};
            queueMicrotask(() => {
              if (transactionAbort) {
                aborts.push(source.name);
                const handler = tx.onabort;
                if (typeof handler === "function") handler({ target: tx });
                return;
              }
              if (cursorError) {
                const handler = request.onerror;
                if (typeof handler === "function") handler({ target: { error: new Error("cursor failed") } });
                return;
              }
              const stores = source.stores[name];
              const values = stores && typeof stores === "object" ? stores : {};
              const key = args[0];
              const exists = typeof key === "string" && Object.prototype.hasOwnProperty.call(values, key);
              const handler = request.onsuccess;
              if (typeof handler === "function") {
                handler({ target: { result: exists ? { key, value: values[key] } : null } });
              }
            });
            return request;
          },
        });
        return tx;
      },
    };
    return db;
  };

  const indexedDB = {
    databases: () => Promise.resolve(databaseList),
    open: (...args: unknown[]) => {
      const name = String(args[0]);
      opens.push({ name, argc: args.length });
      const request: Record<string, unknown> = {};
      queueMicrotask(() => {
        if (openError) {
          const handler = request.onerror;
          if (typeof handler === "function") handler({ target: { error: new Error("open failed") } });
          return;
        }
        const source = dbs.find((db) => db.name === name);
        if (!source) {
          const handler = request.onerror;
          if (typeof handler === "function") handler({ target: { error: new Error("open missing") } });
          return;
        }
        const db = makeDb(source);
        if (forceUpgrade) {
          const upgrade = request.onupgradeneeded;
          if (typeof upgrade === "function") {
            const tx = record(db.transaction("__upgrade__", "versionchange"));
            upgrade({ target: { result: db }, transaction: tx });
          }
        }
        const handler = request.onsuccess;
        if (typeof handler === "function") handler({ target: { result: db } });
      });
      return request;
    },
  };
  return {
    api: indexedDB,
    opens,
    transactions,
    cursors,
    closes,
    aborts,
    setDatabases: (value: unknown) => { databaseList = value; },
    setForceUpgrade: (value: boolean) => { forceUpgrade = value; },
    setOpenError: (value: boolean) => { openError = value; },
    setCursorError: (value: boolean) => { cursorError = value; },
    setTransactionAbort: (value: boolean) => { transactionAbort = value; },
    setCloseError: (value: boolean) => { closeError = value; },
  };
};

const loadBackground = (idb: FakeIdb) => {
  let granted: string[] = [];
  let dataCollection: string[] = [];
  let resultMutator: ((value: Record<string, unknown>) => Record<string, unknown>) | null = null;
  let storageGet: (keys: unknown) => Promise<Record<string, unknown>> = async (keys) => {
    const out: Record<string, unknown> = {};
    for (const key of Array.isArray(keys) ? keys : []) {
      if (key === "rinkaStorageArea.local") out[key] = granted.includes("local");
      if (key === "rinkaStorageArea.session") out[key] = granted.includes("session");
      if (key === "rinkaStorageArea.cookie") out[key] = granted.includes("cookie");
      if (key === "rinkaStorageArea.indexeddb") out[key] = granted.includes("indexeddb");
    }
    return out;
  };
  const calls = { script: 0 };
  const worlds: unknown[] = [];
  const functions: unknown[] = [];
  const listener = () => {};
  const browserTab = { id: 7, url: tab.url, title: tab.title, active: true, status: "complete" };
  const context: Record<string, unknown> = {
    console,
    URL,
    location: new URL(tab.url),
    setTimeout,
    clearTimeout,
    queueMicrotask,
    indexedDB: idb.api,
    document: { cookie: "" },
    window: {
      localStorage: { getItem: () => null },
      sessionStorage: { getItem: () => null },
    },
    browser: {
      permissions: {
        getAll: async () => ({ data_collection: dataCollection }),
        contains: async () => true,
        onAdded: { addListener: listener },
        onRemoved: { addListener: listener },
      },
      storage: {
        local: { get: (keys: unknown) => storageGet(keys), set: async () => {} },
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
          functions.push(request.func);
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
    functions,
    setGranted: (value: string[]) => { granted = value; },
    setDataCollection: (value: string[]) => { dataCollection = value; },
    setResultMutator: (value: ((input: Record<string, unknown>) => Record<string, unknown>) | null) => { resultMutator = value; },
    setStorageGet: (value: (keys: unknown) => Promise<Record<string, unknown>>) => { storageGet = value; },
  };
};

const storageResult = (area = "indexeddb") => ({
  tab: { ...tab },
  key: "token",
  area,
  ...(area === "indexeddb" ? { database: "db", store: "store" } : {}),
  value: "idb-secret",
  exists: true,
  truncated: false,
});

const idbArgs = { tabId: 7, key: "token", area: "indexeddb", database: "db", store: "store" };

const sampleIdb = (): FakeIdb => fakeIndexedDb([
  {
    name: "db",
    stores: {
      store: {
        token: "idb-secret",
        empty: "",
        object: { nested: true, n: 2 },
        null: null,
        undefined: undefined,
        long: "x".repeat(100001),
      },
      other: { token: "other-store" },
    },
  },
  { name: "db-other", stores: { store: { token: "wrong-db" } } },
]);

test("C5 addon capabilities: indexeddbは既存3 areaから独立した既定OFFで、booleanだけを保存する", async () => {
  const capabilities = loadCapabilities();
  assert.deepEqual(record(capabilities).STORAGE_AREAS, ["local", "session", "cookie", "indexeddb"]);
  assert.equal(record(record(capabilities).STORAGE_KEYS).indexeddb, "rinkaStorageArea.indexeddb");
  assert.deepEqual(api(capabilities, "normalizeStorageAreas")(["indexeddb", "indexeddb", "unknown", "local"]), ["indexeddb", "local"]);
  assert.deepEqual(api(capabilities, "normalizeStorageAreas")("indexeddb"), []);
  assert.throws(() => api(capabilities, "requireStorageArea")([], "indexeddb"), /indexeddb|IndexedDB/);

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
  await api(capabilities, "setStorageArea")(storage, "indexeddb", true);
  assert.deepEqual(await api(capabilities, "readStorageAreas")(storage), ["indexeddb"]);
  await api(capabilities, "setStorageArea")(storage, "local", true);
  assert.deepEqual(await api(capabilities, "readStorageAreas")(storage), ["local", "indexeddb"]);
  await api(capabilities, "setStorageArea")(storage, "indexeddb", false);
  assert.deepEqual(await api(capabilities, "readStorageAreas")(storage), ["local"]);
  assert.ok(writes.every((write) => Object.keys(write).length === 1 && typeof Object.values(write)[0] === "boolean"));
  assert.deepEqual(Object.keys(data).sort(), ["rinkaStorageArea.indexeddb", "rinkaStorageArea.local"]);
});

test("C5 host read_storage: indexeddb同意をbackend・監査より先に強制し、database/storeとmacro実stepも検査する", async () => {
  const capabilities = await import("../native-host/src/capabilities.ts");
  const backend = createAddonBackend(() => { throw new Error("unexpected native request"); });
  assert.throws(() => api(capabilities, "requireStorageArea")(backend, "indexeddb"), /indexeddb|IndexedDB/);
  const seen: { tabId: number; key: string; area: string; database: string; store: string }[] = [];
  record(backend).readStorage = async (tabId: number, key: string, area: string, database: string, store: string) => {
    seen.push({ tabId, key, area, database, store });
    return { tab: { ...tab, tabId }, value: "idb-secret", exists: true, truncated: false };
  };
  record(backend).openTab = async (url: string) => ({ tab: { ...tab, tabId: 7, url } });
  record(backend).listTabs = async () => ({ tabs: [{ ...tab }] });
  backend.onMessage({ t: "mode", v: "write" });
  const d = deps(backend, "c5-host");
  const auditPath = join(tmp, "c5-host.jsonl");
  await assert.rejects(callTool("read_storage", idbArgs, d), /indexeddb|IndexedDB/);
  assert.equal(seen.length, 0, "consent must be enforced before backend");
  assert.equal(readFileSync(auditPath, "utf8"), "", "consent must be enforced before audit");

  grantAreas(backend, ["indexeddb", "indexeddb", "unknown"]);
  assert.deepEqual(api(backend, "getStorageAreas")(), ["indexeddb"]);
  const result = await callTool("read_storage", idbArgs, d);
  assert.deepEqual(Object.keys(result).sort(), ["exists", "key", "tab", "truncated", "value"]);
  assert.equal(result.key, "token");
  assert.match(String(result.value), /idb-secret/);
  assert.deepEqual(seen, [{ tabId: 7, key: "token", area: "indexeddb", database: "db", store: "store" }]);

  for (const invalid of [
    { ...idbArgs, key: "" },
    { ...idbArgs, key: "x".repeat(201) },
    { ...idbArgs, database: "" },
    { ...idbArgs, database: "x".repeat(201) },
    { ...idbArgs, store: "" },
    { ...idbArgs, store: "x".repeat(201) },
    { tabId: 7, key: "token", area: "indexeddb", store: "store" },
    { tabId: 7, key: "token", area: "indexeddb", database: "db" },
    { ...idbArgs, database: undefined },
    { ...idbArgs, store: undefined },
    { tabId: 7, key: "token", area: "local", database: "db", store: "store" },
    { tabId: 7, key: "token", area: "cookie", database: undefined, store: undefined },
    { ...idbArgs, extra: true },
  ]) {
    await assert.rejects(callTool("read_storage", invalid, d));
  }
  assert.equal(seen.length, 1, "invalid args must not reach backend");
  const audit = readFileSync(auditPath, "utf8");
  assert.ok(audit.includes('"area":"indexeddb"'));
  assert.ok(audit.includes('"database":"db"'));
  assert.ok(audit.includes('"store":"store"'));
  assert.ok(!audit.includes("idb-secret"), "IndexedDB value must not reach audit");

  const dryBackend = createAddonBackend(() => { throw new Error("unexpected native request"); });
  const dry = await callTool("run_macro", { steps: [
    { call: "open_tab", tab: "t1", args: { url: tab.url } },
    { call: "read_storage", tab: "t1", args: { key: "token", area: "indexeddb", database: "db", store: "store" } },
  ] }, deps(dryBackend, "c5-dry"));
  assert.equal(dry.dryRun, true, "macro dryRun needs no indexeddb consent");

  const realBackend = createAddonBackend(() => { throw new Error("unexpected native request"); });
  let realReads = 0;
  record(realBackend).openTab = async (url: string) => ({ tab: { ...tab, tabId: 7, url } });
  record(realBackend).readStorage = async () => {
    realReads += 1;
    return { tab: { ...tab }, value: "secret", exists: true, truncated: false };
  };
  record(realBackend).listTabs = async () => ({ tabs: [{ ...tab }] });
  realBackend.onMessage({ t: "mode", v: "write" });
  const realDeps = deps(realBackend, "c5-real");
  const steps = [
    { call: "open_tab", tab: "t1", args: { url: tab.url } },
    { call: "read_storage", tab: "t1", args: { key: "token", area: "indexeddb", database: "db", store: "store" } },
  ];
  const denied = await callTool("run_macro", { dryRun: false, steps }, realDeps);
  assert.equal(denied.ok, false);
  assert.equal(denied.failedStep, 1);
  assert.equal(realReads, 0, "real macro step must enforce indexeddb consent");
  grantAreas(realBackend, ["indexeddb"]);
  const allowed = await callTool("run_macro", { dryRun: false, steps }, realDeps);
  assert.equal(allowed.ok, true);
  assert.equal(realReads, 1);
  assert.equal(TOOLS.length, 27);
});

test("C5 backend: database/storeをstorage/getへ転送し、条件付き応答欄を厳格検査する", async (t) => {
  const sent: Record<string, unknown>[] = [];
  const backend = createAddonBackend((value) => { sent.push(record(value)); });
  const readStorage = api(backend, "readStorage");
  const ok = Promise.resolve(readStorage(7, "token", "indexeddb", "db", "store"));
  const request = record(sent[0]);
  assert.equal(request.cmd, "storage/get");
  assert.deepEqual(request.args, idbArgs);
  const id = request.id;
  if (typeof id !== "number") throw new Error("test internal: id expected");
  backend.onMessage({ t: "resp", id, ok: true, result: storageResult() });
  assert.deepEqual(await ok, { tab: { ...tab }, value: "idb-secret", exists: true, truncated: false });

  const invalid: Record<string, unknown>[] = [
    { ...storageResult(), tab: { ...tab, tabId: 8 } },
    { ...storageResult(), key: "other" },
    { ...storageResult(), area: "local" },
    { ...storageResult(), database: "other" },
    { ...storageResult(), store: "other" },
    { ...storageResult(), database: undefined },
    { ...storageResult(), store: undefined },
    { ...storageResult(), value: 42 },
    { ...storageResult(), exists: "true" },
    { ...storageResult(), truncated: undefined },
    { ...storageResult(), exists: false, value: "secret", truncated: false },
    { ...storageResult(), exists: false, value: null, truncated: true },
    { ...storageResult(), exists: true, value: null },
  ];
  for (const result of invalid) {
    const pending = Promise.resolve(readStorage(7, "token", "indexeddb", "db", "store"));
    const current = record(sent[sent.length - 1]);
    const currentId = current.id;
    if (typeof currentId !== "number") throw new Error("test internal: id expected");
    backend.onMessage({ t: "resp", id: currentId, ok: true, result });
    await assert.rejects(pending, /fail-closed/);
  }

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const malformed = Promise.resolve(readStorage(7, "token", "indexeddb", "db", "store"));
  t.mock.timers.tick(15000);
  await assert.rejects(malformed, (error: unknown) => {
    assert.equal(record(error).code, "NATIVE_HOST_UNAVAILABLE");
    assert.match(String(record(error).rawCause), /fail-closed（IndexedDBを取得できません）/);
    return true;
  });
  t.mock.timers.reset();
});

test("C5 background: indexeddb専用funcをMAIN worldで呼び、同意取消しと不正arg・応答不一致を実行前に止める", async () => {
  const idb = sampleIdb();
  const env = loadBackground(idb);
  env.setGranted(["indexeddb"]);
  const handle = api(env.context, "handleReq");
  const read = (args: unknown) => Promise.resolve(handle({ cmd: "storage/get", args }));
  const raw = record(await read(idbArgs));
  assert.equal(raw.area, "indexeddb");
  assert.equal(raw.database, "db");
  assert.equal(raw.store, "store");
  assert.equal(raw.value, "idb-secret");
  assert.equal(raw.exists, true);
  assert.ok(env.worlds.every((world) => world === "MAIN"));
  assert.equal(env.functions.length, 1);
  assert.match(String(env.functions[0]), /indexedDB/);

  const before = env.calls.script;
  env.setGranted([]);
  await assert.rejects(read(idbArgs), /indexeddb|IndexedDB/);
  assert.equal(env.calls.script, before, "revoked indexeddb consent must stop before MAIN-world execution");
  env.setGranted(["local"]);
  await assert.rejects(read(idbArgs), /indexeddb|IndexedDB/);
  assert.equal(env.calls.script, before, "local consent must not enable indexeddb");
  env.setGranted(["indexeddb"]);
  await assert.rejects(read({ tabId: 7, key: "token", area: "local", database: "db", store: "store" }), /localStorage|database|store/);
  assert.equal(env.calls.script, before, "indexeddb consent must not enable localStorage");

  for (const invalid of [
    { ...idbArgs, database: undefined },
    { ...idbArgs, store: undefined },
    { tabId: 7, key: "token", area: "indexeddb", store: "store" },
    { tabId: 7, key: "token", area: "indexeddb", database: "db" },
    { ...idbArgs, extra: true },
    { tabId: 7, key: "token", area: "unknown", database: "db", store: "store" },
  ]) {
    await assert.rejects(read(invalid));
  }
  assert.equal(env.calls.script, before, "invalid args must not reach in-page execution");

  env.setResultMutator((input) => ({ ...input, database: "other" }));
  await assert.rejects(read(idbArgs), /一致|矛盾/);
  env.setResultMutator((input) => ({ ...input, store: "other" }));
  await assert.rejects(read(idbArgs), /一致|矛盾/);
  env.setResultMutator((input) => ({ ...input, exists: false, value: null, truncated: true }));
  await assert.rejects(read(idbArgs), /一致|矛盾/);
  env.setResultMutator(null);

  const source = String(api(env.context, "indexedDbStorageFunc"));
  assert.ok(source.includes("indexedDB.databases()"));
  assert.ok(source.includes("openCursor"));
  assert.ok(!source.includes("getAll") && !source.includes("openKeyCursor") && !source.includes("deleteDatabase"));
  assert.ok(!source.includes("fetch(") && !source.includes("eval(") && !source.includes("Function("));
  assert.ok(!source.includes(".continue("));
});

test("C5 in-page IndexedDB: 完全一致・直接openCursor・値の直列化・不存在とclose/abortをfail-closedで固定する", async () => {
  const idb = sampleIdb();
  const env = loadBackground(idb);
  const read = api(env.context, "indexedDbStorageFunc");
  const call = (key: string, database = "db", store = "store") => Promise.resolve(read(key, database, store));
  const okValue = async (key: string, database = "db", store = "store") => {
    const result = record(await call(key, database, store));
    assert.equal(result.ok, true, String(result.error));
    return result;
  };
  const expectIdbError = async (pending: Promise<unknown>, pattern: RegExp) => {
    let result: Record<string, unknown> | null = null;
    try {
      result = record(await pending);
    } catch (error) {
      assert.match(String(error), pattern);
      return;
    }
    assert.equal(result.ok, false);
    assert.match(String(result.error), pattern);
  };

  const missingDb = await okValue("token", "missing", "store");
  assert.equal(missingDb.exists, false);
  assert.equal(missingDb.value, null);
  assert.equal(idb.opens.length, 0, "missing database must return before open");
  const similar = await okValue("token", "d", "store");
  assert.equal(similar.exists, false, "database name match must be exact");
  assert.equal(idb.opens.length, 0);

  assert.equal((await okValue("empty")).value, "");
  assert.equal((await okValue("empty")).exists, true);
  assert.equal((await okValue("object")).value, JSON.stringify({ nested: true, n: 2 }));
  assert.equal((await okValue("null")).value, "null");
  const absent = await okValue("absent");
  assert.equal(absent.exists, false);
  assert.equal(absent.value, null);
  assert.equal(absent.truncated, false);
  const long = await okValue("long");
  assert.equal(long.truncated, true);
  assert.equal(String(long.value).length, 100000);
  await expectIdbError(call("undefined"), /undefined|JSON|直列化/);

  assert.ok(idb.opens.length >= 7);
  assert.ok(idb.opens.every((open) => open.name === "db" && open.argc === 1), "open must not specify a version");
  assert.ok(idb.transactions.filter((tx) => tx.store === "store").every((tx) => tx.mode === "readonly"));
  assert.ok(idb.cursors.every((cursor) => cursor.args.length === 1 && typeof cursor.args[0] === "string"));
  assert.equal(idb.closes.length, idb.opens.length, "every opened DB must be closed, including errors");

  const beforeMissingStore = idb.opens.length;
  await expectIdbError(call("token", "db", "missing-store"), /store|ストア/);
  assert.equal(idb.opens.length, beforeMissingStore + 1);
  assert.equal(idb.closes.length, idb.opens.length, "missing store must close the opened DB");

  idb.setDatabases(null);
  await expectIdbError(call("token"), /databases|一覧|取得/);
  idb.setDatabases([{ name: "db", version: 1 }]);
  idb.setCursorError(true);
  await expectIdbError(call("token"), /cursor|読み取り|取得/);
  assert.equal(idb.closes.length, idb.opens.length, "cursor error must close the opened DB");
  idb.setCursorError(false);

  idb.setTransactionAbort(true);
  const aborted = await Promise.race([
    call("token"),
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "test timeout" }), 25)),
  ]);
  await expectIdbError(Promise.resolve(aborted), /abort|transaction/);
  assert.equal(idb.closes.length, idb.opens.length, "transaction abort must close the opened DB");
  idb.setTransactionAbort(false);

  idb.setForceUpgrade(true);
  const opensBeforeUpgrade = idb.opens.length;
  const abortsBeforeUpgrade = idb.aborts.length;
  await expectIdbError(call("token"), /upgrade|バージョン|更新/);
  assert.equal(idb.opens.length, opensBeforeUpgrade + 1);
  assert.equal(idb.aborts.length, abortsBeforeUpgrade + 1, "unexpected upgrade must abort");
  assert.equal(idb.closes.length, idb.opens.length, "unexpected upgrade must close");
  idb.setForceUpgrade(false);

  idb.setCloseError(true);
  await expectIdbError(call("token"), /close|閉じる|読み取り|取得/);
  idb.setCloseError(false);

  const source = String(read);
  assert.ok(!source.includes("getAll") && !source.includes("getAllKeys") && !source.includes("openKeyCursor"));
  assert.ok(!source.includes("deleteDatabase") && !source.includes(".put(") && !source.includes(".add(") && !source.includes(".delete("));
  assert.ok(!source.includes(".continue(") && !source.includes("fetch(") && !source.includes("eval(") && !source.includes("Function("));
});
