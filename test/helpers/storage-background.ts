import { browserInteractionStub } from "./browser.ts";
import { expectRecord } from "./common.ts";
import { evaluateExtensionFile } from "./vm-loader.ts";

type TabInfo = {
  tabId: number;
  url: string;
  title: string;
  active: boolean;
};

type ResultMutator = (value: Record<string, unknown>) => Record<string, unknown>;
type StorageGet = (keys: unknown) => Promise<Record<string, unknown>>;

type StorageBackgroundOptions = {
  root: string;
  tab: TabInfo;
  areas: readonly string[];
  localValues?: Record<string, string>;
  sessionValues?: Record<string, string>;
  storageValue?: string;
  document?: Record<string, unknown>;
  indexedDB?: unknown;
};

export const loadStorageBackground = (options: StorageBackgroundOptions) => {
  let granted: string[] = [];
  let dataCollection: string[] = [];
  let resultMutator: ResultMutator | null = null;
  let storageGet: StorageGet = async (keys) => {
    const out: Record<string, unknown> = {};
    for (const key of Array.isArray(keys) ? keys : []) {
      if (typeof key !== "string" || !key.startsWith("rinkaStorageArea.")) continue;
      const area = key.slice("rinkaStorageArea.".length);
      if (options.areas.includes(area)) out[key] = granted.includes(area);
    }
    return out;
  };
  const calls = { script: 0 };
  const worlds: unknown[] = [];
  const functions: unknown[] = [];
  const storageReads: string[] = [];
  const listener = () => {};
  const browserTab = {
    id: options.tab.tabId,
    url: options.tab.url,
    title: options.tab.title,
    active: options.tab.active,
    status: "complete",
  };
  const storage = (area: string, values: Record<string, string>) => ({
    getItem: (key: string) => {
      storageReads.push(`${area}:${key}`);
      if (options.storageValue !== undefined) return options.storageValue;
      return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null;
    },
  });
  const context: Record<string, unknown> = {
    console,
    URL,
    location: new URL(options.tab.url),
    setTimeout,
    clearTimeout,
    queueMicrotask,
    ...(options.indexedDB === undefined ? {} : { indexedDB: options.indexedDB }),
    ...(options.document === undefined ? {} : { document: options.document }),
    window: {
      localStorage: storage("local", options.localValues ?? {}),
      sessionStorage: storage("session", options.sessionValues ?? {}),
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
      ...browserInteractionStub(browserTab, listener),
      scripting: {
        executeScript: async (request: Record<string, unknown>) => {
          calls.script += 1;
          worlds.push(request.world);
          functions.push(request.func);
          const fn = request.func;
          const args = Array.isArray(request.args) ? request.args : [];
          if (typeof fn !== "function") throw new Error("test internal: func expected");
          const raw = await fn(...args);
          const result = resultMutator === null ? raw : resultMutator(expectRecord(raw, "in-page result"));
          return [{ result }];
        },
      },
    },
  };
  for (const name of ["guards.js", "errors.js", "capabilities.js", "page-functions.js", "background.js"]) {
    evaluateExtensionFile(options.root, name, context);
  }
  return {
    context,
    calls,
    worlds,
    functions,
    storageReads,
    setGranted: (value: string[]) => { granted = value; },
    setDataCollection: (value: string[]) => { dataCollection = value; },
    setResultMutator: (value: ResultMutator | null) => { resultMutator = value; },
    setStorageGet: (value: StorageGet) => { storageGet = value; },
  };
};
