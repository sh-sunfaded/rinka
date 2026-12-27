/** C4 read_storage: addon側のcookie独立同意とdocument.cookieの厳格なparserを固定する。host側の検査はnative-hostのgo testへ移行済み。 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { api, compareText, record } from "./helpers/common.ts";
import { fakeConsentStorage, loadCapabilities } from "./helpers/storage.ts";
import { loadStorageBackground } from "./helpers/storage-background.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tab = { tabId: 7, url: "https://example.invalid/", title: "例", active: true };

const loadBackground = () => {
  let cookieJar = "";
  let cookieReads = 0;
  const document = {
    get cookie() {
      cookieReads += 1;
      return cookieJar;
    },
  };
  const env = loadStorageBackground({
    root: ROOT,
    tab,
    areas: ["local", "session", "cookie"],
    document,
    localValues: { token: "local-secret" },
    sessionValues: { token: "session-secret" },
  });
  return {
    ...env,
    getCookieReads: () => cookieReads,
    setCookie: (value: string) => { cookieJar = value; },
  };
};

test("C4 addon capabilities: cookieはlocal/sessionから独立した既定OFFで、booleanだけを保存する", async () => {
  const capabilities = loadCapabilities(ROOT);
  assert.deepEqual(record(capabilities).STORAGE_AREAS, ["local", "session", "cookie", "indexeddb"]);
  assert.equal(record(capabilities).STORAGE_KEYS && record(record(capabilities).STORAGE_KEYS).cookie, "rinkaStorageArea.cookie");
  assert.deepEqual(api(capabilities, "normalizeStorageAreas")(["cookie", "cookie", "unknown", "local"]), ["cookie", "local"]);
  assert.deepEqual(api(capabilities, "normalizeStorageAreas")("cookie"), []);
  assert.throws(() => api(capabilities, "requireStorageArea")([], "cookie"), /cookie/);

  const { data, writes, storage } = fakeConsentStorage();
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
  assert.deepEqual(Object.keys(data).sort(compareText), ["rinkaStorageArea.cookie", "rinkaStorageArea.local", "rinkaStorageArea.session"]);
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
