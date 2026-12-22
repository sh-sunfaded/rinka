/** C7 named macro: MCP management tools, local administration guard, masking and audit boundaries. */

import { test } from "node:test";
import { fixedBash, fixedTestEnvironment } from "./helpers/common.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createAddonBackend } from "../native-host/src/backend.ts";
import { createAudit } from "../native-host/src/audit.ts";
import { validateEnvironment } from "../native-host/src/config.ts";
import type { Config } from "../native-host/src/config.ts";
import { handleRpcMessage, isRpcOk } from "../native-host/src/mcp.ts";
import { callTool, isWriteTool, TOOLS } from "../native-host/src/tools.ts";
import type { ToolDeps } from "../native-host/src/tools.ts";
import { isRecord } from "../native-host/src/types.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "native-host", "install", "rinka-host.sh");

const expectRecord = (value: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(`テスト内部エラー: ${what}がrecordでない`);
  return value;
};

const tempDir = (name: string): string => mkdtempSync(join(tmpdir(), `rinka-c7-${name}-`));
const pathFor = (home: string): string => join(home, ".config", "rinka", "macros.json");
const simpleSteps = () => [{ call: "list_tabs", args: {} }];
const secretSteps = () => [
  { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
  { call: "page_fill", tab: "t1", args: { fields: [{ selector: "#q", value: "fill-secret-value" }] } },
  { call: "fetch_url", args: { url: "https://example.invalid/", headers: [{ name: "Authorization", value: "header-secret-value" }] } },
];

const testConfig = (path: string, auditPath: string, macroAdmin: boolean): Config => ({
  host: "127.0.0.1",
  port: 0,
  token: "x".repeat(40),
  readMaxBytes: 65536,
  screenshotMaxBytes: 4194304,
  historyMaxRows: 20,
  auditPath,
  macrosPath: path,
  macroAdmin,
  writeTimeoutSec: 1800,
  sudoFill: false,
  sudoFillUrls: [],
  fillMaxBytes: 4096,
  macroBudgetSec: 300,
  sliceChars: 100000,
  macroMaxResponseBytes: null,
});

const localDeps = (home: string, mode: "read" | "write", macroAdmin: boolean) => {
  const path = pathFor(home);
  const auditPath = join(home, "audit.jsonl");
  const backend = createAddonBackend(() => {
    throw new Error("macro management must not call the browser backend");
  });
  backend.onMessage({ t: "mode", v: mode });
  const deps: ToolDeps = {
    config: testConfig(path, auditPath, macroAdmin),
    audit: createAudit(auditPath, () => "2026-12-20T00:00:00.000Z"),
    backend,
    now: () => 0,
  };
  return { deps, path, auditPath };
};

const rpcCall = async (deps: ToolDeps, id: number, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const response = await handleRpcMessage({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, deps);
  assert.ok(isRpcOk(response), `${name}: JSON-RPC responseがありません`);
  assert.equal(response.result.isError, false, `${name}: ${JSON.stringify(response.result)}`);
  return expectRecord(response.result.structuredContent, `${name} structuredContent`);
};

const runCli = (home: string, args: string[], input?: string) => {
  return spawnSync(fixedBash(), [SCRIPT, "macro", ...args], {
    env: fixedTestEnvironment(home), input, encoding: "utf8",
  });
};

test("C7 registry: 27 toolsのREAD/WRITE分類と、管理4工具をrun_macro stepから除外する", async () => {
  assert.equal(TOOLS.length, 27);
  const readNames = TOOLS.filter((tool) => tool.name !== "run_macro" && !isWriteTool(tool.name)).map((tool) => tool.name);
  const writeNames = TOOLS.filter((tool) => isWriteTool(tool.name)).map((tool) => tool.name);
  assert.equal(readNames.length, 13);
  assert.equal(writeNames.length, 13);
  assert.ok(readNames.includes("macro_list") && readNames.includes("macro_show"));
  assert.ok(writeNames.includes("macro_add") && writeNames.includes("macro_delete"));
  assert.equal(TOOLS.filter((tool) => tool.name === "run_macro").length, 1);

  const { deps } = localDeps(tempDir("registry"), "read", false);
  for (const call of ["macro_list", "macro_show", "macro_add", "macro_delete"]) {
    await assert.rejects(
      callTool("run_macro", { steps: [{ call, args: {} }] }, deps),
      /既存22工具のみ/,
      `${call}をrun_macro stepへ追加しないこと`,
    );
  }
});

test("C7 READ: MCPのlist/showだけがbrowser無しで動き、showは常にmaskしてrevealを拒否する", async () => {
  const home = tempDir("read");
  const path = pathFor(home);
  const macros = await import("../native-host/src/macros.ts");
  await macros.addMacro(path, "secret", secretSteps());
  const { deps } = localDeps(home, "read", false);

  const listed = await rpcCall(deps, 1, "macro_list", {});
  assert.deepEqual(listed, { macros: [{ name: "secret", stepCount: 3, mode: "0600" }] });
  const shown = await rpcCall(deps, 2, "macro_show", { name: "secret" });
  const shownText = JSON.stringify(shown);
  assert.ok(shownText.includes('"***"'));
  assert.ok(!shownText.includes("fill-secret-value"));
  assert.ok(!shownText.includes("header-secret-value"));

  const revealed = await handleRpcMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "macro_show", arguments: { name: "secret", reveal: true } },
  }, deps);
  assert.ok(isRpcOk(revealed));
  assert.equal(revealed.result.isError, true);
  assert.ok(JSON.stringify(revealed.result).includes("未知の引数"));
  assert.ok(!JSON.stringify(revealed.result).includes("fill-secret-value"));
});

test("C7 WRITE: add/deleteはWRITE状態とRINKA_MACRO_ADMINの両方を要求し、拒否時はfileを変えない", async () => {
  const readHome = tempDir("read-guard");
  const read = localDeps(readHome, "read", true);
  await assert.rejects(callTool("macro_add", { name: "demo", steps: simpleSteps() }, read.deps), /WRITE状態/);
  assert.equal(existsSync(read.path), false);

  const home = tempDir("admin-guard");
  const denied = localDeps(home, "write", false);
  await assert.rejects(callTool("macro_add", { name: "demo", steps: simpleSteps() }, denied.deps), /RINKA_MACRO_ADMIN/);
  assert.equal(existsSync(denied.path), false);

  const allowed = localDeps(home, "write", true);
  assert.deepEqual(await callTool("macro_add", { name: "demo", steps: simpleSteps() }, allowed.deps), { name: "demo", stepCount: 1, mode: "0600" });
  assert.equal(statSync(allowed.path).mode & 0o777, 0o600);
  const before = readFileSync(allowed.path, "utf8");
  await assert.rejects(callTool("macro_delete", { name: "demo" }, denied.deps), /RINKA_MACRO_ADMIN/);
  assert.equal(readFileSync(allowed.path, "utf8"), before);
  assert.deepEqual(await callTool("macro_delete", { name: "demo" }, allowed.deps), { deleted: "demo" });
  assert.deepEqual(await (await import("../native-host/src/macros.ts")).listMacros(allowed.path), []);
});

test("C7 shared storage: CLIとMCPが同一fileを往復し、MCP showへ原文を返さない", async () => {
  const home = tempDir("shared");
  const added = runCli(home, ["add", "from-cli", "-"], JSON.stringify({ steps: secretSteps() }));
  assert.equal(added.status, 0, added.stderr);
  const { deps, path } = localDeps(home, "write", true);

  const listed = await rpcCall(deps, 11, "macro_list", {});
  assert.deepEqual(listed, { macros: [{ name: "from-cli", stepCount: 3, mode: "0600" }] });
  const shown = await rpcCall(deps, 12, "macro_show", { name: "from-cli" });
  assert.ok(!JSON.stringify(shown).includes("secret-value"));

  const mcpAdded = await rpcCall(deps, 13, "macro_add", { name: "from-mcp", steps: simpleSteps() });
  assert.deepEqual(mcpAdded, { name: "from-mcp", stepCount: 1, mode: "0600" });
  const cliListed = runCli(home, ["list"]);
  assert.equal(cliListed.status, 0, cliListed.stderr);
  assert.deepEqual(JSON.parse(cliListed.stdout), [
    { name: "from-cli", stepCount: 3, mode: "0600" },
    { name: "from-mcp", stepCount: 1, mode: "0600" },
  ]);

  const mcpDeleted = await rpcCall(deps, 14, "macro_delete", { name: "from-cli" });
  assert.deepEqual(mcpDeleted, { deleted: "from-cli" });
  const cliDeleted = runCli(home, ["delete", "from-mcp"]);
  assert.equal(cliDeleted.status, 0, cliDeleted.stderr);
  assert.deepEqual(await rpcCall(deps, 15, "macro_list", {}), { macros: [] });
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("C7 audit: 名前とstep数だけを記録し、secret・step本文・browser URLを残さない", async () => {
  const { deps, auditPath } = localDeps(tempDir("audit"), "write", true);
  await callTool("macro_add", { name: "secret", steps: secretSteps() }, deps);
  await callTool("macro_list", {}, deps);
  await callTool("macro_show", { name: "secret" }, deps);
  await callTool("macro_delete", { name: "secret" }, deps);

  const text = readFileSync(auditPath, "utf8");
  const entries = text.trim().split("\n").map((line) => expectRecord(JSON.parse(line), "audit entry"));
  assert.deepEqual(entries.map((entry) => ({ tool: entry.tool, args: entry.args, write: entry.write ?? 0 })), [
    { tool: "macro_add", args: { name: "secret", stepCount: 3 }, write: 1 },
    { tool: "macro_list", args: {}, write: 0 },
    { tool: "macro_show", args: { name: "secret" }, write: 0 },
    { tool: "macro_delete", args: { name: "secret" }, write: 1 },
  ]);
  for (const entry of entries) assert.ok(!("url" in entry), "local administrationにbrowser URLを付けない");
  for (const forbidden of ["fill-secret-value", "header-secret-value", "#q", "Authorization", '"steps"', '"fields"', '"headers"']) {
    assert.ok(!text.includes(forbidden), `監査へ${forbidden}を記録しないこと`);
  }
});

test("C7 config: RINKA_MACRO_ADMINは既定OFFでstrict boolだけを受理する", () => {
  const home = tempDir("config");
  const token = "x".repeat(40);
  assert.equal(validateEnvironment({ RINKA_TOKEN: token }, home).macroAdmin, false);
  assert.equal(validateEnvironment({ RINKA_TOKEN: token, RINKA_MACRO_ADMIN: "1" }, home).macroAdmin, true);
  assert.equal(validateEnvironment({ RINKA_TOKEN: token, RINKA_MACRO_ADMIN: "true" }, home).macroAdmin, true);
  assert.equal(validateEnvironment({ RINKA_TOKEN: token, RINKA_MACRO_ADMIN: "0" }, home).macroAdmin, false);
  assert.throws(() => validateEnvironment({ RINKA_TOKEN: token, RINKA_MACRO_ADMIN: "maybe" }, home), /RINKA_MACRO_ADMIN/);
});
