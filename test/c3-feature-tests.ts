/** C3 read_storage: local/session の独立同意・厳格な引数と応答・監査非漏洩を固定する。 */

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
const tmp = mkdtempSync(join(tmpdir(), "rinka-c3-test-"));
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
  let resultMutator: ((value: Record<string, unknown>) => Record<string, unknown>) | null = null;
  let storageGet: (keys: unknown) => Promise<Record<string, unknown>> = async (keys) => {
    const out: Record<string, unknown> = {};
    for (const key of Array.isArray(keys) ? keys : []) {
      if (key === "rinkaStorageArea.local") out[key] = granted.includes("local");
      if (key === "rinkaStorageArea.session") out[key] = granted.includes("session");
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
    setGranted: (value: string[]) => { granted = value; },
    setDataCollection: (value: string[]) => { dataCollection = value; },
    setResultMutator: (value: ((input: Record<string, unknown>) => Record<string, unknown>) | null) => { resultMutator = value; },
    setStorageGet: (value: (keys: unknown) => Promise<Record<string, unknown>>) => { storageGet = value; },
  };
};

const storageResult = (area = "local") => ({
  tab: { ...tab },
  key: "token",
  area,
  value: `${area}-secret`,
  exists: true,
  truncated: false,
});

test("C3 addon capabilities: local/sessionは独立した既定OFFで、booleanだけをarea別keyへ保存する", async () => {
  const capabilities = loadCapabilities();
  assert.deepEqual(record(capabilities).STORAGE_AREAS.slice(0, 2), ["local", "session"]);
  assert.deepEqual(api(capabilities, "normalizeStorageAreas")(["local", "local", "unknown", "session"]), ["local", "session"]);
  assert.deepEqual(api(capabilities, "normalizeStorageAreas")("local"), []);
  assert.throws(() => api(capabilities, "requireStorageArea")([], "local"), /localStorage/);

  const data: Record<string, unknown> = {};
  const writes: Record<string, unknown>[] = [];
  let releaseRevocation: (() => void) | null = null;
  const revocationGate = new Promise<void>((resolve) => { releaseRevocation = resolve; });
  const storage = {
    local: {
      get: async (keys: string[]) => Object.fromEntries(keys.filter((key) => key in data).map((key) => [key, data[key]])),
      set: async (update: Record<string, unknown>) => {
        writes.push({ ...update });
        if (update["rinkaStorageArea.local"] === false) await revocationGate;
        Object.assign(data, update);
      },
    },
  };
  assert.deepEqual(await api(capabilities, "readStorageAreas")(storage), []);
  await api(capabilities, "setStorageArea")(storage, "local", true);
  await api(capabilities, "setStorageArea")(storage, "session", true);
  assert.deepEqual(await api(capabilities, "readStorageAreas")(storage), ["local", "session"]);

  const revoking = Promise.resolve(api(capabilities, "setStorageArea")(storage, "local", false));
  await Promise.resolve();
  const granting = Promise.resolve(api(capabilities, "setStorageArea")(storage, "session", true));
  if (releaseRevocation === null) throw new Error("test internal: revocation gate expected");
  releaseRevocation();
  await Promise.all([revoking, granting]);
  assert.equal(data["rinkaStorageArea.local"], false, "stale read must not resurrect revoked local consent");
  assert.equal(data["rinkaStorageArea.session"], true);
  assert.ok(writes.every((write) => Object.keys(write).length === 1 && typeof Object.values(write)[0] === "boolean"));
  assert.deepEqual(Object.keys(data).sort(), ["rinkaStorageArea.local", "rinkaStorageArea.session"]);
});

test("C3 host capabilities: 初期値は空で、area通知の付与・取消し・不正値をfail-closedに扱う", async () => {
  const capabilities = await import("../native-host/src/capabilities.ts");
  const requireStorageArea = record(capabilities).requireStorageArea;
  assert.equal(typeof requireStorageArea, "function");
  const backend = createAddonBackend(() => {});
  assert.deepEqual(api(backend, "getStorageAreas")(), []);
  assert.throws(() => api(capabilities, "requireStorageArea")(backend, "local"), /localStorage/);
  grantAreas(backend, ["local", "local", "unknown"]);
  assert.deepEqual(api(backend, "getStorageAreas")(), ["local"]);
  assert.doesNotThrow(() => api(capabilities, "requireStorageArea")(backend, "local"));
  assert.throws(() => api(capabilities, "requireStorageArea")(backend, "session"), /sessionStorage/);
  grantAreas(backend, ["session"]);
  assert.deepEqual(api(backend, "getStorageAreas")(), ["session"]);
  assert.throws(() => api(capabilities, "requireStorageArea")(backend, "local"), /localStorage/);
  grantAreas(backend, "local");
  assert.deepEqual(api(backend, "getStorageAreas")(), []);
});

test("C3 host read_storage: area既定・独立同意・厳格な引数・既存応答shape・監査非漏洩を検査する", async () => {
  const backend = createAddonBackend(() => { throw new Error("unexpected native request"); });
  const seen: { tabId: number; key: string; area: string }[] = [];
  record(backend).readStorage = async (tabId: number, key: string, area: string) => {
    seen.push({ tabId, key, area });
    return { tab: { ...tab, tabId }, value: `${area}-secret`, exists: true, truncated: false };
  };
  const d = deps(backend, "host");
  const auditPath = join(tmp, "host.jsonl");
  await assert.rejects(callTool("read_storage", { tabId: 7, key: "token" }, d), /localStorage/);
  assert.equal(seen.length, 0, "consent must be enforced before backend");
  assert.equal(readFileSync(auditPath, "utf8"), "", "consent must be enforced before audit");

  grantAreas(backend, ["local"]);
  const local = await callTool("read_storage", { tabId: 7, key: "token" }, d);
  assert.deepEqual(Object.keys(local).sort(), ["exists", "key", "tab", "truncated", "value"]);
  assert.equal(local.key, "token");
  assert.match(String(local.value), /local-secret/);
  assert.deepEqual(seen, [{ tabId: 7, key: "token", area: "local" }]);
  await assert.rejects(callTool("read_storage", { tabId: 7, key: "token", area: "session" }, d), /sessionStorage/);
  assert.equal(seen.length, 1);

  grantAreas(backend, ["local", "session"]);
  await callTool("read_storage", { tabId: 7, key: "token", area: "session" }, d);
  assert.equal(seen.length, 2);
  for (const args of [
    { tabId: 7, key: "token", area: "indexeddb" },
    { tabId: 7, key: "token", extra: true },
    { tabId: 7, key: "" },
    { tabId: 7, key: "x".repeat(201) },
  ]) {
    await assert.rejects(callTool("read_storage", args, d));
  }
  assert.equal(seen.length, 2, "invalid args must not reach backend");
  const audit = readFileSync(auditPath, "utf8");
  assert.ok(audit.includes('"area":"local"') && audit.includes('"area":"session"'));
  assert.ok(!audit.includes("local-secret") && !audit.includes("session-secret"));

  const dryBackend = createAddonBackend(() => { throw new Error("unexpected native request"); });
  const dry = await callTool("run_macro", { steps: [
    { call: "open_tab", tab: "t1", args: { url: tab.url } },
    { call: "read_storage", tab: "t1", args: { key: "token", area: "session" } },
  ] }, deps(dryBackend, "dry"));
  assert.equal(dry.dryRun, true, "macro dryRun needs no storage consent");
  assert.equal(TOOLS.length, 27);
});

test("C3 backend: storage/getのareaとtabId/key/value/exists/truncatedを厳格検査する", async () => {
  const sent: Record<string, unknown>[] = [];
  const backend = createAddonBackend((value) => { sent.push(record(value)); });
  const readStorage = api(backend, "readStorage");
  const ok = Promise.resolve(readStorage(7, "token", "session"));
  const request = record(sent[0]);
  assert.equal(request.cmd, "storage/get");
  assert.deepEqual(request.args, { tabId: 7, key: "token", area: "session" });
  const id = request.id;
  if (typeof id !== "number") throw new Error("test internal: id expected");
  backend.onMessage({ t: "resp", id, ok: true, result: storageResult("session") });
  assert.deepEqual(await ok, { tab: { ...tab }, value: "session-secret", exists: true, truncated: false });

  const invalid: Record<string, unknown>[] = [
    { ...storageResult(), tab: { ...tab, tabId: 8 } },
    { ...storageResult(), key: "other" },
    { ...storageResult(), area: "session" },
    { ...storageResult(), value: 42 },
    { ...storageResult(), exists: "true" },
    { ...storageResult(), truncated: undefined },
    { ...storageResult(), exists: false, value: "secret", truncated: false },
    { ...storageResult(), exists: false, value: null, truncated: true },
    { ...storageResult(), exists: true, value: null },
  ];
  for (const result of invalid) {
    const pending = Promise.resolve(readStorage(7, "token", "local"));
    const current = record(sent[sent.length - 1]);
    const currentId = current.id;
    if (typeof currentId !== "number") throw new Error("test internal: id expected");
    backend.onMessage({ t: "resp", id: currentId, ok: true, result });
    await assert.rejects(pending, /fail-closed/);
  }
});

test("C3 background: local/sessionをMAIN worldで読み、同意取消しと未知argを実行前に拒否する", async () => {
  const env = loadBackground();
  const handle = api(env.context, "handleReq");
  const request = { cmd: "storage/get", args: { tabId: 7, key: "token" } };
  await assert.rejects(Promise.resolve(handle(request)), /localStorage/);
  assert.equal(env.calls.script, 0);

  env.setGranted(["local", "session"]);
  const local = record(await handle(request));
  assert.equal(local.area, "local");
  assert.equal(local.value, "local-secret");
  const session = record(await handle({ cmd: "storage/get", args: { tabId: 7, key: "token", area: "session" } }));
  assert.equal(session.area, "session");
  assert.equal(session.value, "session-secret");
  const absent = record(await handle({ cmd: "storage/get", args: { tabId: 7, key: "absent", area: "session" } }));
  assert.equal(absent.exists, false);
  assert.equal(absent.value, null);
  assert.equal(env.calls.script, 3);
  assert.ok(env.worlds.every((world) => world === "MAIN"));
  assert.deepEqual(env.storageReads, ["local:token", "session:token", "session:absent"]);

  env.setGranted(["local"]);
  await assert.rejects(Promise.resolve(handle({ cmd: "storage/get", args: { tabId: 7, key: "token", area: "session" } })), /sessionStorage/);
  assert.equal(env.calls.script, 3, "revoked area must stop before in-page execution");
  for (const args of [
    { tabId: 7, key: "token", area: "indexeddb" },
    { tabId: 7, key: "token", extra: true },
    { tabId: 7, key: "" },
  ]) {
    await assert.rejects(Promise.resolve(handle({ cmd: "storage/get", args })));
  }
  assert.equal(env.calls.script, 3);
});

test("C3 background: 不正なin-page応答と古い非同期同意読込をfail-closedで拒否する", async () => {
  const env = loadBackground();
  env.setGranted(["local"]);
  const handle = api(env.context, "handleReq");
  const request = { cmd: "storage/get", args: { tabId: 7, key: "token" } };
  env.setResultMutator((value) => ({ ...value, area: "session" }));
  await assert.rejects(Promise.resolve(handle(request)), /一致/);
  env.setResultMutator((value) => ({ ...value, exists: false, value: "secret", truncated: false }));
  await assert.rejects(Promise.resolve(handle(request)), /矛盾/);
  env.setResultMutator((value) => ({ ...value, value: 42 }));
  await assert.rejects(Promise.resolve(handle(request)), /一致/);
  assert.equal(env.calls.script, 3);

  const racing = loadBackground();
  const racingHandle = api(racing.context, "handleReq");
  const resolvers: ((value: Record<string, unknown>) => void)[] = [];
  racing.setStorageGet(() => new Promise<Record<string, unknown>>((resolve) => { resolvers.push(resolve); }));
  const first = Promise.resolve(racingHandle(request)).then(() => null, (error: unknown) => error);
  while (resolvers.length < 1) await Promise.resolve();
  const second = Promise.resolve(racingHandle(request));
  while (resolvers.length < 2) await Promise.resolve();
  resolvers[1]({ "rinkaStorageArea.local": true });
  await second;
  assert.equal(racing.calls.script, 1);
  resolvers[0]({});
  const staleError = await first;
  assert.match(String(staleError), /更新中/);
  assert.equal(racing.calls.script, 1, "stale consent read must not reach in-page execution");
  racing.setStorageGet(async () => ({ "rinkaStorageArea.local": true }));
  await racingHandle(request);
  assert.equal(racing.calls.script, 2);
});
