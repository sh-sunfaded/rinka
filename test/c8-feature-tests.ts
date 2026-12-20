/** C8 named macro: saved-name resolution, full static validation and existing callTool execution guards. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createAddonBackend } from "../native-host/src/backend.ts";
import type { AddonBackend } from "../native-host/src/backend.ts";
import { createAudit } from "../native-host/src/audit.ts";
import type { Config } from "../native-host/src/config.ts";
import { addMacro, showMacro } from "../native-host/src/macros.ts";
import { callTool, TOOLS } from "../native-host/src/tools.ts";
import type { ToolDeps } from "../native-host/src/tools.ts";
import { isRecord } from "../native-host/src/types.ts";

const tempDir = (name: string): string => mkdtempSync(join(tmpdir(), `rinka-c8-${name}-`));
const pathFor = (home: string): string => join(home, ".config", "rinka", "macros.json");

const expectRecord = (value: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(`テスト内部エラー: ${what}がrecordでない`);
  return value;
};

const expectArray = (value: unknown, what: string): unknown[] => {
  if (!Array.isArray(value)) throw new Error(`テスト内部エラー: ${what}が配列でない`);
  return value;
};

const testConfig = (path: string, auditPath: string): Config => ({
  host: "127.0.0.1",
  port: 0,
  token: "x".repeat(40),
  readMaxBytes: 65536,
  screenshotMaxBytes: 4194304,
  historyMaxRows: 20,
  auditPath,
  macrosPath: path,
  macroAdmin: false,
  writeTimeoutSec: 1800,
  sudoFill: false,
  sudoFillUrls: [],
  fillMaxBytes: 4096,
  macroBudgetSec: 300,
  sliceChars: 100000,
  macroMaxResponseBytes: null,
});

const createHarness = (home: string, mode: "read" | "write") => {
  const path = pathFor(home);
  const auditPath = join(home, "audit.jsonl");
  const requests: Record<string, unknown>[] = [];
  let backend: AddonBackend | null = null;
  backend = createAddonBackend((outgoing) => {
    requests.push(outgoing);
    const id = outgoing.id;
    const cmd = outgoing.cmd;
    const args = isRecord(outgoing.args) ? outgoing.args : {};
    if (typeof id !== "number" || typeof cmd !== "string" || backend === null) {
      throw new Error("C8 test backend: invalid outgoing request");
    }
    const tab = { tabId: 99, url: "https://example.invalid/", title: "C8", active: true };
    let result: Record<string, unknown>;
    if (cmd === "tabs/list") {
      result = { tabs: [tab] };
    } else if (cmd === "tabs/open") {
      result = { tab: { ...tab, url: typeof args.url === "string" ? args.url : tab.url } };
    } else if (cmd === "page/fill") {
      const fields = Array.isArray(args.fields) ? args.fields : [];
      result = {
        tab,
        tabAfter: tab,
        navigation: "unknown",
        fields: fields.map((field) => {
          if (!isRecord(field) || typeof field.selector !== "string" || typeof field.value !== "string") {
            throw new Error("C8 test backend: invalid fill field");
          }
          return { selector: field.selector, valueLength: field.value.length };
        }),
      };
    } else if (cmd === "page/scroll") {
      result = { tab, tabAfter: tab, navigation: "unknown", scrollY: 600 };
    } else if (cmd === "tabs/close") {
      result = { tab };
    } else {
      throw new Error(`C8 test backend: unexpected cmd ${cmd}`);
    }
    backend.onMessage({ t: "resp", id, ok: true, result });
  });
  if (backend === null) throw new Error("C8 test backend: initialization failed");
  backend.onMessage({ t: "mode", v: mode });
  backend.onMessage({
    t: "capabilities",
    dataCollection: ["personallyIdentifyingInfo", "authenticationInfo"],
    storageAreas: ["local", "session", "cookie", "indexeddb"],
  });
  const deps: ToolDeps = {
    config: testConfig(path, auditPath),
    audit: createAudit(auditPath, () => "2026-12-20T00:00:00.000Z"),
    backend,
    now: () => 0,
  };
  return { deps, path, auditPath, requests };
};

const writeStore = (path: string, store: unknown): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
};

const requestCommands = (requests: Record<string, unknown>[]): unknown[] =>
  requests.map((request) => request.cmd);

const auditText = (path: string): string => existsSync(path) ? readFileSync(path, "utf8") : "";

const executableSteps = () => [
  { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
  { call: "page_fill", tab: "t1", args: { fields: [{ selector: "#q", value: "c8-raw-fill-secret" }] } },
  { call: "close_tab", tab: "t1", args: {} },
];

test("C8 schema/name: 保存名を既定dryRunで静的検査し、backendへ触らず保存名を監査する", async () => {
  const run = TOOLS.find((tool) => tool.name === "run_macro");
  if (run === undefined) throw new Error("run_macro schemaがありません");
  const schema = expectRecord(run.inputSchema, "run_macro schema");
  const properties = expectRecord(schema.properties, "run_macro properties");
  assert.ok("macro" in properties, "inputSchemaにmacro名字参照を公開すること");
  const required = Array.isArray(schema.required) ? schema.required : [];
  assert.ok(!required.includes("steps"), "stepsを無条件必須にしないこと");

  const home = tempDir("dry");
  const { deps, path, auditPath, requests } = createHarness(home, "read");
  await addMacro(path, "demo", [
    { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
    { call: "page_scroll", tab: "t1", args: { direction: "down", amount: 100 } },
  ]);
  const result = await callTool("run_macro", { macro: "demo" }, deps);
  assert.equal(result.dryRun, true);
  assert.equal(result.ok, true);
  assert.equal(expectArray(result.steps, "dry steps").length, 2);
  assert.deepEqual(requestCommands(requests), [], "dryRunはbackendへ送らない");
  const entries = auditText(auditPath).trim().split("\n").map((line) => expectRecord(JSON.parse(line), "audit"));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].tool, "run_macro");
  assert.deepEqual(entries[0].args, { name: "demo", steps: 2, dryRun: 1 });
});

test("C8 union: stepsとmacroの同時指定・両方不在・不正名・未知argを拒否する", async () => {
  const home = tempDir("union");
  const { deps, path, requests } = createHarness(home, "read");
  await addMacro(path, "demo", [{ call: "list_tabs", args: {} }]);
  const inline = [{ call: "list_tabs", args: {} }];
  await assert.rejects(callTool("run_macro", { macro: "demo", steps: inline }, deps), /macro.*steps|steps.*macro/);
  await assert.rejects(callTool("run_macro", {}, deps), /macro.*steps|steps.*macro/);
  await assert.rejects(callTool("run_macro", { macro: "Bad" }, deps), /名前/);
  await assert.rejects(callTool("run_macro", { macro: "demo", unexpected: true }, deps), /未知の引数/);
  assert.deepEqual(requestCommands(requests), []);
});

test("C8 missing: 存在しない保存名を監査・backendの前に拒否する", async () => {
  const home = tempDir("missing");
  const { deps, auditPath, requests } = createHarness(home, "read");
  await assert.rejects(callTool("run_macro", { macro: "missing" }, deps), /見つかりません/);
  assert.deepEqual(requestCommands(requests), []);
  assert.equal(auditText(auditPath), "");
});

test("C8 saved validation: 保存stepもparseMacroの再帰・引数・管理工具拒否を通る", async () => {
  const home = tempDir("saved-validation");
  const { deps, path, auditPath, requests } = createHarness(home, "read");
  writeStore(path, {
    version: 1,
    macros: [
      { name: "recursive", steps: [{ call: "run_macro", args: { macro: "recursive" } }] },
      { name: "badurl", steps: [{ call: "open_tab", tab: "t1", args: { url: "ftp://example.invalid/" } }] },
      { name: "management", steps: [{ call: "macro_list", args: {} }] },
    ],
  });
  await assert.rejects(callTool("run_macro", { macro: "recursive" }, deps), /再帰/);
  await assert.rejects(callTool("run_macro", { macro: "badurl" }, deps), /http/);
  await assert.rejects(callTool("run_macro", { macro: "management" }, deps), /macro管理4工具/);
  assert.deepEqual(requestCommands(requests), []);
  assert.equal(auditText(auditPath), "");
});

test("C8 execution: maskを解除した保存値を既存callTool・label・capability・監査経路で実行する", async () => {
  const home = tempDir("execute");
  const { deps, path, auditPath, requests } = createHarness(home, "write");
  await addMacro(path, "demo", executableSteps());
  const masked = await showMacro(path, "demo");
  assert.ok(JSON.stringify(masked).includes('"***"'));
  assert.ok(!JSON.stringify(masked).includes("c8-raw-fill-secret"));

  const result = await callTool("run_macro", { macro: "demo", dryRun: false }, deps);
  assert.equal(result.ok, true);
  assert.equal(result.dryRun, false);
  assert.deepEqual(requestCommands(requests), ["tabs/open", "page/fill", "tabs/close", "tabs/list"]);
  const fillRequest = requests.find((request) => request.cmd === "page/fill");
  if (fillRequest === undefined) throw new Error("page/fill requestがありません");
  const fillArgs = expectRecord(fillRequest.args, "page/fill args");
  assert.equal(fillArgs.tabId, 99, "保存stepもopen_tabのlabelを実tabIdへ解決する");
  const fields = expectArray(fillArgs.fields, "page/fill fields");
  assert.equal(expectRecord(fields[0], "fill field").value, "c8-raw-fill-secret", "実行だけ原文を使いmask値を送らない");
  const text = auditText(auditPath);
  assert.ok(!text.includes("c8-raw-fill-secret"), "実行時もfill原文を監査へ残さない");
  assert.ok(!text.includes('"***"'), "mask値も監査へ残さない");
  const entries = text.trim().split("\n").map((line) => expectRecord(JSON.parse(line), "audit"));
  assert.deepEqual(entries.map((entry) => entry.tool), ["run_macro", "open_tab", "page_fill", "close_tab", "list_tabs"]);
  assert.deepEqual(entries[0].args, { name: "demo", steps: 3, dryRun: 0 });
});

test("C8 step guard: READ中の保存WRITE stepを既存guardでfail_fast停止する", async () => {
  const home = tempDir("read-guard");
  const { deps, path, requests } = createHarness(home, "read");
  await addMacro(path, "demo", [
    { call: "list_tabs", args: {} },
    { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
    { call: "list_tabs", args: {} },
  ]);
  const result = await callTool("run_macro", { macro: "demo", dryRun: false }, deps);
  assert.equal(result.ok, false);
  assert.equal(result.stoppedReason, "stepFailed");
  assert.equal(result.failedStep, 1);
  assert.equal(expectArray(result.steps, "partial report").length, 2);
  assert.deepEqual(requestCommands(requests), ["tabs/list"], "拒否したopen_tabと後続stepをbackendへ送らない");
});
