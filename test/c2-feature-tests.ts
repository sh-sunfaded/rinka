/** C2 fetch_page: addon側のguardとbackgroundのpage principal・same-origin・GET/HEAD・同意を固定する。host側の検査はnative-hostのgo testへ移行済み。 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { api, record } from "./helpers/common.ts";
import { browserInteractionStub } from "./helpers/browser.ts";
import { evaluateExtensionFile, loadExtensionGlobal } from "./helpers/vm-loader.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tab = { tabId: 7, url: "https://example.invalid/", title: "例", active: true };
const requestUrl = "https://example.invalid/api";

const loadGuards = (): Record<string, unknown> =>
  record(loadExtensionGlobal(ROOT, "guards.js", "rinkaGuards"));

const loadBackground = () => {
  let granted: string[] = ["authenticationInfo"];
  let responseUrl = requestUrl;
  let inPage = false;
  const calls = { script: 0, bodyReads: 0 };
  const worlds: (string | undefined)[] = [];
  const fetchCalls: string[] = [];
  const fetchOptions: Record<string, unknown>[] = [];
  const listener = () => {};
  const browserTab = { id: 7, url: tab.url, title: tab.title, active: true, status: "complete" };
  const context: Record<string, unknown> = {
    console,
    URL,
    location: new URL(tab.url),
    setTimeout,
    clearTimeout,
    fetch: async (url: unknown, options: unknown) => {
      fetchCalls.push(inPage ? "page" : "extension");
      fetchOptions.push(record(options));
      return {
        status: 200,
        ok: true,
        url: responseUrl,
        headers: { get: () => "text/plain" },
        text: async () => {
          calls.bodyReads += 1;
          return "page-secret";
        },
      };
    },
    browser: {
      permissions: {
        getAll: async () => ({ data_collection: granted }),
        contains: async () => true,
        onAdded: { addListener: listener },
        onRemoved: { addListener: listener },
      },
      ...browserInteractionStub(browserTab, listener),
      scripting: {
        executeScript: async (request: Record<string, unknown>) => {
          calls.script += 1;
          worlds.push(typeof request.world === "string" ? request.world : undefined);
          const fn = request.func;
          const args = Array.isArray(request.args) ? request.args : [];
          if (typeof fn !== "function") throw new Error("test internal: func expected");
          inPage = true;
          try {
            const result = await fn(...args);
            return [{ result }];
          } finally {
            inPage = false;
          }
        },
      },
    },
  };
  for (const name of ["guards.js", "errors.js", "capabilities.js", "page-functions.js", "background.js"]) {
    evaluateExtensionFile(ROOT, name, context);
  }
  return {
    context,
    calls,
    fetchCalls,
    fetchOptions,
    worlds,
    setGranted: (value: string[]) => { granted = value; },
    setResponseUrl: (value: string) => { responseUrl = value; },
  };
};

test("C2 addon guards: 未知arg・userinfo・POST・cross-originを拒否し、既定GETを正規化する", () => {
  const guards = loadGuards();
  const commands = guards.WRITE_CMDS;
  if (!(commands instanceof Set)) throw new Error("test internal: WRITE_CMDS expected");
  assert.equal(commands.has("page/fetch"), false, "fetch_page is READ");
  const validate = api(guards, "requirePageFetchArgs");
  assert.deepEqual(validate({ tabId: 7, url: requestUrl }, tab.url), { tabId: 7, url: requestUrl, method: "GET" });
  assert.deepEqual(validate({ tabId: 7, url: requestUrl, method: "HEAD" }, tab.url), { tabId: 7, url: requestUrl, method: "HEAD" });
  for (const args of [
    { tabId: 7, url: "https://other.invalid/api" },
    { tabId: 7, url: "https://user@example.invalid/api" },
    { tabId: 7, url: requestUrl, method: "POST" },
    { tabId: 7, url: requestUrl, headers: [] },
    { tabId: 7, url: requestUrl, credentials: "omit" },
    { tabId: 7, url: requestUrl, redirect: "follow" },
    { tabId: 7, url: requestUrl, extra: true },
  ]) {
    assert.throws(() => validate(args, tab.url));
  }
});

test("C2 background: 固定page fetch・HEAD非読取・response origin・同意取消し・fallbackなしを検査する", async () => {
  const env = loadBackground();
  const handle = api(env.context, "handleReq");
  const request = { cmd: "page/fetch", args: { tabId: 7, url: requestUrl } };
  const result = record(await handle(request));
  assert.equal(result.method, "GET");
  assert.equal(result.body, "page-secret");
  assert.equal(env.calls.script, 1);
  assert.equal(env.calls.bodyReads, 1);
  const options = env.fetchOptions[0];
  assert.equal(options.method, "GET");
  assert.equal(options.credentials, "include");
  assert.equal(options.redirect, "error");
  assert.equal("headers" in options, false);

  const head = record(await handle({ cmd: "page/fetch", args: { tabId: 7, url: requestUrl, method: "HEAD" } }));
  assert.equal(head.method, "HEAD");
  assert.equal(head.body, "");
  assert.equal(env.calls.bodyReads, 1, "HEAD must not read response body");

  await assert.rejects(Promise.resolve(handle({ cmd: "page/fetch", args: { tabId: 7, url: "https://other.invalid/api" } })), /origin/);
  assert.equal(env.calls.script, 2, "cross-origin must not reach in-page execution");
  env.setResponseUrl("https://other.invalid/api");
  await assert.rejects(Promise.resolve(handle(request)), /origin/);
  env.setResponseUrl(requestUrl);
  const beforeRevoke = env.calls.script;
  env.setGranted([]);
  await assert.rejects(Promise.resolve(handle(request)), /authenticationInfo/);
  assert.equal(env.calls.script, beforeRevoke, "revoked consent must stop before in-page execution");
  assert.ok(env.fetchCalls.length > 0 && env.fetchCalls.every((via) => via === "page"), "extension fetch fallback is forbidden");
  assert.ok(env.worlds.length > 0 && env.worlds.every((world) => world === "MAIN"), "fetch_page must execute in the page MAIN world");
});

