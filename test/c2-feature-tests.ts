/** C2 fetch_page: page principal・same-origin・GET/HEAD・authenticationInfoを固定する。 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { createAddonBackend } from "../native-host/src/backend.ts";
import { createAudit } from "../native-host/src/audit.ts";
import { callTool, isWriteTool, TOOLS } from "../native-host/src/tools.ts";
import { isRecord } from "../native-host/src/types.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "rinka-c2-test-"));
const tab = { tabId: 7, url: "https://example.invalid/", title: "例", active: true };
const requestUrl = "https://example.invalid/api";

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

const pageResult = (tabId: number, url: string, method: "GET" | "HEAD") => ({
  tab: { ...tab, tabId },
  url,
  method,
  responseUrl: url,
  status: 200,
  ok: true,
  contentType: "text/plain",
  body: method === "HEAD" ? "" : "page-secret",
});

const loadGuards = (): Record<string, unknown> => {
  const source = readFileSync(join(ROOT, "extension", "guards.js"), "utf8");
  return record(new Function(`${source}\nreturn globalThis.rinkaGuards;`)());
};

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
  for (const name of ["guards.js", "errors.js", "capabilities.js", "background.js"]) {
    runInNewContext(readFileSync(join(ROOT, "extension", name), "utf8"), context);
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

test("C2 host: 既定GET・厳格な引数・同意前拒否・untrusted bodyと監査非漏洩を検査する", async () => {
  const backend = createAddonBackend(() => { throw new Error("unexpected native request"); });
  let seen = 0;
  record(backend).fetchPage = async (tabId: number, url: string, method: "GET" | "HEAD") => {
    seen += 1;
    return pageResult(tabId, url, method);
  };
  const d = deps(backend, "host");
  const auditPath = join(tmp, "host.jsonl");
  await assert.rejects(callTool("fetch_page", { tabId: 7, url: requestUrl }, d), /authenticationInfo/);
  assert.equal(seen, 0, "consent must be enforced before backend");
  assert.equal(readFileSync(auditPath, "utf8"), "", "consent must be enforced before audit");
  backend.onMessage({ t: "capabilities", dataCollection: ["authenticationInfo"] });
  const result = await callTool("fetch_page", { tabId: 7, url: requestUrl }, d);
  assert.equal(result.method, "GET");
  assert.equal(result.url, requestUrl);
  assert.match(String(result.body), /page-secret/);
  assert.match(String(result.body), /<rinka-page-content untrusted="true">/);
  assert.equal(seen, 1);
  for (const args of [
    { tabId: 7, url: "ftp://example.invalid/api" },
    { tabId: 7, url: "https://user@example.invalid/api" },
    { tabId: 7, url: requestUrl, method: "POST" },
    { tabId: 7, url: requestUrl, headers: [] },
    { tabId: 7, url: requestUrl, credentials: "omit" },
    { tabId: 7, url: requestUrl, redirect: "follow" },
    { tabId: 7, url: requestUrl, extra: true },
  ]) {
    await assert.rejects(callTool("fetch_page", args, d));
  }
  assert.equal(seen, 1, "invalid args must not reach backend");
  const audit = readFileSync(auditPath, "utf8");
  assert.ok(audit.includes('"tabId":7') && audit.includes('"method":"GET"') && audit.includes(requestUrl));
  assert.ok(!audit.includes("page-secret") && !audit.includes("cookie"));
});

test("C2 backend: page/fetchのcmdとtab/url/method/response origin・応答形状を厳格検査する", async () => {
  const sent: Record<string, unknown>[] = [];
  const backend = createAddonBackend((value) => { sent.push(value); });
  const fetchPage = api(backend, "fetchPage");
  const pending = Promise.resolve(fetchPage(7, requestUrl, "GET"));
  const request = record(sent[0]);
  assert.equal(request.cmd, "page/fetch");
  assert.deepEqual(request.args, { tabId: 7, url: requestUrl, method: "GET" });
  const id = request.id;
  if (typeof id !== "number") throw new Error("test internal: id expected");
  backend.onMessage({ t: "resp", id, ok: true, result: { ...pageResult(7, requestUrl, "GET"), responseUrl: "https://other.invalid/api" } });
  await assert.rejects(pending, /fail-closed/);

  const wrongMethod = Promise.resolve(fetchPage(7, requestUrl, "HEAD"));
  const wrongMethodRequest = record(sent[1]);
  const wrongMethodId = wrongMethodRequest.id;
  if (typeof wrongMethodId !== "number") throw new Error("test internal: id expected");
  backend.onMessage({ t: "resp", id: wrongMethodId, ok: true, result: pageResult(7, requestUrl, "GET") });
  await assert.rejects(wrongMethod, /fail-closed/);

  const ok = Promise.resolve(fetchPage(7, requestUrl, "GET"));
  const okRequest = record(sent[2]);
  const okId = okRequest.id;
  if (typeof okId !== "number") throw new Error("test internal: id expected");
  backend.onMessage({ t: "resp", id: okId, ok: true, result: pageResult(7, requestUrl, "GET") });
  const result = record(await ok);
  assert.equal(result.method, "GET");
  assert.equal(result.responseUrl, requestUrl);
});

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

test("C2 macro: dryRunは同意不要・実stepは同意必須で、工具数は27本", async () => {
  assert.equal(TOOLS.length, 27);
  assert.equal(TOOLS.filter((tool) => isWriteTool(tool.name)).length, 13);
  const backend = createAddonBackend(() => { throw new Error("unexpected native request"); });
  backend.onMessage({ t: "mode", v: "write" });
  let seen = 0;
  backend.openTab = async (url, active) => ({ tab: { tabId: 7, url, title: "例", active } });
  record(backend).fetchPage = async (tabId: number, url: string, method: "GET" | "HEAD") => {
    seen += 1;
    return pageResult(tabId, url, method);
  };
  backend.listTabs = async () => ({ tabs: [tab] });
  const d = deps(backend, "macro");
  const steps = [
    { call: "open_tab", tab: "t1", args: { url: tab.url } },
    { call: "fetch_page", tab: "t1", args: { url: requestUrl } },
  ];
  const dry = await callTool("run_macro", { dryRun: true, steps }, d);
  assert.equal(dry.ok, true);
  assert.equal(seen, 0);
  const denied = await callTool("run_macro", { dryRun: false, steps }, d);
  assert.equal(denied.ok, false);
  assert.equal(seen, 0);
  backend.onMessage({ t: "capabilities", dataCollection: ["authenticationInfo"] });
  const actual = await callTool("run_macro", { dryRun: false, steps }, d);
  assert.equal(actual.ok, true);
  assert.equal(seen, 1);
  assert.match(JSON.stringify(actual), /"method":"GET"/);
});
