import assert from "node:assert/strict";

import { createAddonBackend } from "../../native-host/src/backend.ts";
import type { AddonBackend } from "../../native-host/src/backend.ts";
import type { TabInfo } from "../../native-host/src/types.ts";
import { expectRecord, record } from "./common.ts";
import { loadExtensionGlobal } from "./vm-loader.ts";

export const loadCapabilities = (root: string): Record<string, unknown> =>
  record(loadExtensionGlobal(root, "capabilities.js", "rinkaCapabilities"));

export const fakeConsentStorage = (
  beforeSet?: (update: Record<string, unknown>) => Promise<void>,
) => {
  const data: Record<string, unknown> = {};
  const writes: Record<string, unknown>[] = [];
  const storage = {
    local: {
      get: async (keys: unknown) => Object.fromEntries(
        (Array.isArray(keys) ? keys : [])
          .filter((key) => typeof key === "string" && key in data)
          .map((key) => [String(key), data[String(key)]]),
      ),
      set: async (update: Record<string, unknown>) => {
        writes.push({ ...update });
        if (beforeSet !== undefined) await beforeSet(update);
        Object.assign(data, update);
      },
    },
  };
  return { data, writes, storage };
};

export const createStorageMacroBackend = (tab: TabInfo, value = "secret") => {
  const backend = createAddonBackend(() => { throw new Error("unexpected native request"); });
  let reads = 0;
  const record = expectRecord(backend, "macro backend");
  record.openTab = async (url: string) => ({ tab: { ...tab, tabId: 7, url } });
  record.listTabs = async () => ({ tabs: [{ ...tab }] });
  record.readStorage = async () => {
    reads += 1;
    return { tab: { ...tab }, value, exists: true, truncated: false };
  };
  backend.onMessage({ t: "mode", v: "write" });
  return { backend, readCount: () => reads };
};

type StorageContractOptions = {
  tab: TabInfo;
  area: string;
  value: string;
  invalidRequestArea?: string;
  invalidValue?: string;
  wrongArea: string;
  database?: string;
  store?: string;
  extraInvalid?: Record<string, unknown>[];
};

const storageResult = (
  tab: TabInfo,
  area: string,
  value: string,
  database?: string,
  store?: string,
): Record<string, unknown> => ({
  tab: { ...tab },
  key: "token",
  area,
  ...(database === undefined || store === undefined ? {} : { database, store }),
  value,
  exists: true,
  truncated: false,
});

export const assertStorageBackendContract = async (options: StorageContractOptions) => {
  const sent: Record<string, unknown>[] = [];
  const backend = createAddonBackend((value) => { sent.push(expectRecord(value, "storage request")); });
  const readStorage = (...args: unknown[]): unknown => {
    const fn = expectRecord(backend, "storage backend").readStorage;
    if (typeof fn !== "function") throw new Error("test internal: readStorage expected");
    return fn(...args);
  };
  const validArgs = options.database === undefined || options.store === undefined
    ? [7, "token", options.area]
    : [7, "token", options.area, options.database, options.store];
  const expectedArgs = options.database === undefined || options.store === undefined
    ? { tabId: 7, key: "token", area: options.area }
    : { tabId: 7, key: "token", area: options.area, database: options.database, store: options.store };
  const ok = Promise.resolve(readStorage(...validArgs));
  const request = expectRecord(sent[0], "valid storage request");
  assert.equal(request.cmd, "storage/get");
  assert.deepEqual(request.args, expectedArgs);
  const id = request.id;
  if (typeof id !== "number") throw new Error("test internal: id expected");
  backend.onMessage({
    t: "resp",
    id,
    ok: true,
    result: storageResult(options.tab, options.area, options.value, options.database, options.store),
  });
  assert.deepEqual(await ok, {
    tab: { ...options.tab }, value: options.value, exists: true, truncated: false,
  });

  const invalidArea = options.invalidRequestArea ?? options.area;
  const invalidValue = options.invalidValue ?? options.value;
  const base = storageResult(options.tab, invalidArea, invalidValue, options.database, options.store);
  const invalid: Record<string, unknown>[] = [
    { ...base, tab: { ...options.tab, tabId: 8 } },
    { ...base, key: "other" },
    { ...base, area: options.wrongArea },
    ...(options.extraInvalid ?? []).map((update) => ({ ...base, ...update })),
    { ...base, value: 42 },
    { ...base, exists: "true" },
    { ...base, truncated: undefined },
    { ...base, exists: false, value: "secret", truncated: false },
    { ...base, exists: false, value: null, truncated: true },
    { ...base, exists: true, value: null },
  ];
  const invalidArgs = options.database === undefined || options.store === undefined
    ? [7, "token", invalidArea]
    : [7, "token", invalidArea, options.database, options.store];
  for (const result of invalid) {
    const pending = Promise.resolve(readStorage(...invalidArgs));
    const current = expectRecord(sent[sent.length - 1], "invalid storage request");
    const currentId = current.id;
    if (typeof currentId !== "number") throw new Error("test internal: id expected");
    backend.onMessage({ t: "resp", id: currentId, ok: true, result });
    await assert.rejects(pending, /fail-closed/);
  }
  return { backend, sent, readStorage, validArgs };
};

export const storageMacroSteps = (tab: TabInfo, area: string, database?: string, store?: string) => [
  { call: "open_tab", tab: "t1", args: { url: tab.url } },
  {
    call: "read_storage",
    tab: "t1",
    args: {
      key: "token",
      area,
      ...(database === undefined || store === undefined ? {} : { database, store }),
    },
  },
];
