// C11 background: Unicode code-point slicing and explicit paging. Host-side paging checks moved to the Go tests in native-host.

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { callApi, expectRecord, plain } from "./helpers/common.ts";
import { loadStorageBackground } from "./helpers/storage-background.ts";
import { evaluateTestSource } from "./helpers/vm-loader.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const loadBackground = (text: string) => {
  const fetchCalls: Record<string, unknown>[] = [];
  const harness = loadStorageBackground({
    root: ROOT,
    tab: { tabId: 7, url: "https://example.invalid/", title: "C11", active: true },
    areas: ["local", "session", "cookie", "indexeddb"],
    storageValue: text,
    document: { body: { innerText: text }, cookie: "" },
  });
  const { context } = harness;
  harness.setGranted(["local", "session", "cookie", "indexeddb"]);
  harness.setDataCollection(["authenticationInfo", "personallyIdentifyingInfo"]);
  context.setImmediate = setImmediate;
  context.fetch = async (url: string, options: Record<string, unknown>) => {
    fetchCalls.push({ url, options });
    return {
      url,
      status: 200,
      ok: true,
      headers: { get: () => "text/plain" },
      text: async () => text,
    };
  };
  evaluateTestSource("openedTabs.add(7); openedTabOrigins.set(7, \"https://example.invalid\");", context);
  return { context, fetchCalls };
};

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

