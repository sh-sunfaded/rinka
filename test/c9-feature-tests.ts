// C9 run_macro response cap: post-aggregation UTF-8 byte limiting with complete step reports only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAddonBackend } from "../native-host/src/backend.ts";
import type { AddonBackend } from "../native-host/src/backend.ts";
import { createAudit } from "../native-host/src/audit.ts";
import type { Config } from "../native-host/src/config.ts";
import { validateEnvironment } from "../native-host/src/config.ts";
import { addMacro } from "../native-host/src/macros.ts";
import { callTool, TOOLS } from "../native-host/src/tools.ts";
import type { ToolDeps } from "../native-host/src/tools.ts";
import { isRecord } from "../native-host/src/types.ts";

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const tempDir = (name: string): string => mkdtempSync(join(tmpdir(), `rinka-c9-${name}-`));
const pathFor = (home: string): string => join(home, ".config", "rinka", "macros.json");
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

const expectRecord = (value: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(`テスト内部エラー: ${what}がrecordでない`);
  return value;
};

const expectArray = (value: unknown, what: string): unknown[] => {
  if (!Array.isArray(value)) throw new Error(`テスト内部エラー: ${what}が配列でない`);
  return value;
};

const testConfig = (path: string, auditPath: string, macroMaxResponseBytes: number | null = null): Config => ({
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
  macroMaxResponseBytes,
});

const createHarness = (
  home: string,
  mode: "read" | "write",
  macroMaxResponseBytes: number | null = null,
  nowValues: number[] = [0],
) => {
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
      throw new Error("C9 test backend: invalid outgoing request");
    }
    const tab = { tabId: 99, url: "https://example.invalid/", title: "界".repeat(200), active: true };
    let result: Record<string, unknown>;
    if (cmd === "tabs/list") {
      result = { tabs: [tab] };
    } else if (cmd === "tabs/open") {
      result = { tab: { ...tab, url: typeof args.url === "string" ? args.url : tab.url } };
    } else if (cmd === "tabs/read") {
      result = { tab, text: "界".repeat(120) };
    } else if (cmd === "page/fill") {
      const fields = Array.isArray(args.fields) ? args.fields : [];
      result = {
        tab,
        tabAfter: tab,
        navigation: "unknown",
        fields: fields.map((field) => {
          if (!isRecord(field) || typeof field.selector !== "string" || typeof field.value !== "string") {
            throw new Error("C9 test backend: invalid fill field");
          }
          return { selector: field.selector, valueLength: field.value.length };
        }),
      };
    } else if (cmd === "tabs/close") {
      result = { tab };
    } else {
      throw new Error(`C9 test backend: unexpected cmd ${cmd}`);
    }
    backend.onMessage({ t: "resp", id, ok: true, result });
  });
  if (backend === null) throw new Error("C9 test backend: initialization failed");
  backend.onMessage({ t: "mode", v: mode });
  backend.onMessage({
    t: "capabilities",
    dataCollection: ["personallyIdentifyingInfo", "authenticationInfo"],
    storageAreas: ["local", "session", "cookie", "indexeddb"],
  });
  let nowIndex = 0;
  const deps: ToolDeps = {
    config: testConfig(path, auditPath, macroMaxResponseBytes),
    audit: createAudit(auditPath, () => "2026-12-20T00:00:00.000Z"),
    backend,
    now: () => nowValues[Math.min(nowIndex++, nowValues.length - 1)],
  };
  return { deps, path, auditPath, requests };
};

const drySteps = () => Array.from({ length: 20 }, () => ({ call: "list_tabs", args: {} }));

const executableSteps = () => [
  { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
  { call: "read_tab", tab: "t1", args: {} },
  { call: "page_fill", tab: "t1", args: { fields: [{ selector: "#q", value: "c9-raw-fill-secret" }] } },
  { call: "close_tab", tab: "t1", args: {} },
];

const auditText = (path: string): string => existsSync(path) ? readFileSync(path, "utf8") : "";
const requestCommands = (requests: Record<string, unknown>[]): unknown[] => requests.map((request) => request.cmd);

const assertTruncated = (value: unknown, cap: number): Record<string, unknown> => {
  const result = expectRecord(value, "truncated run_macro result");
  assert.equal(result.truncated, true);
  assert.equal(result.maxResponseBytes, cap);
  assert.ok(bytes(result) <= cap, `truncated response ${bytes(result)} exceeds ${cap}`);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(result)));
  const steps = expectArray(result.steps, "truncated steps");
  const totalSteps = result.totalSteps;
  const completedSteps = result.completedSteps;
  const omittedSteps = result.omittedSteps;
  assert.equal(typeof totalSteps, "number");
  assert.equal(typeof completedSteps, "number");
  assert.equal(typeof omittedSteps, "number");
  assert.equal(completedSteps, steps.length);
  assert.equal(completedSteps + omittedSteps, totalSteps);
  return result;
};

test("C9 default: 上限未設定は既存応答を変更せず、truncation metadataも付与しない", async (t) => {
  const home = tempDir("default");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { deps, requests } = createHarness(home, "write");
  const result = await callTool("run_macro", { steps: executableSteps(), dryRun: false }, deps);
  assert.equal(result.ok, true);
  assert.equal(result.truncated, undefined);
  assert.equal(result.completedSteps, undefined);
  assert.equal(expectArray(result.steps, "steps").length, 4);
  assert.equal(expectArray(result.tabs, "tabs").length, 1);
  assert.deepEqual(requestCommands(requests), ["tabs/open", "tabs/read", "page/fill", "tabs/close", "tabs/list"]);
});

test("C9 environment: unset/emptyは無制限、1〜67108864のみ受理し範囲外を起動拒否する", (t) => {
  const home = tempDir("env");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const token = "x".repeat(40);
  assert.equal(validateEnvironment({ RINKA_TOKEN: token }, home).macroMaxResponseBytes, null);
  assert.equal(validateEnvironment({ RINKA_TOKEN: token, RINKA_MACRO_MAX_RESPONSE_BYTES: "" }, home).macroMaxResponseBytes, null);
  assert.equal(validateEnvironment({ RINKA_TOKEN: token, RINKA_MACRO_MAX_RESPONSE_BYTES: "1" }, home).macroMaxResponseBytes, 1);
  assert.equal(
    validateEnvironment({ RINKA_TOKEN: token, RINKA_MACRO_MAX_RESPONSE_BYTES: String(MAX_RESPONSE_BYTES) }, home).macroMaxResponseBytes,
    MAX_RESPONSE_BYTES,
  );
  for (const raw of ["0", String(MAX_RESPONSE_BYTES + 1), "1.5", "abc", "-1"]) {
    assert.throws(
      () => validateEnvironment({ RINKA_TOKEN: token, RINKA_MACRO_MAX_RESPONSE_BYTES: raw }, home),
      /RINKA_MACRO_MAX_RESPONSE_BYTES/,
    );
  }
});

test("C9 schema/precedence: call上限は環境cap以下だけを許可し、同じ値と小さい値を受理する", async (t) => {
  const home = tempDir("precedence");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const def = TOOLS.find((tool) => tool.name === "run_macro");
  assert.ok(def);
  const schema = expectRecord(def.inputSchema, "run_macro schema");
  const properties = expectRecord(schema.properties, "run_macro properties");
  const capSchema = expectRecord(properties.maxResponseBytes, "maxResponseBytes schema");
  assert.equal(capSchema.type, "integer");
  assert.equal(capSchema.minimum, 1);
  assert.equal(capSchema.maximum, MAX_RESPONSE_BYTES);

  const { deps, requests, auditPath } = createHarness(home, "write", 4000);
  const equal = await callTool("run_macro", { steps: drySteps(), maxResponseBytes: 4000 }, deps);
  assert.equal(equal.truncated, undefined);
  const smaller = await callTool("run_macro", { steps: drySteps(), maxResponseBytes: 3000 }, deps);
  assert.equal(smaller.truncated, undefined);
  const beforeRequests = requests.length;
  const beforeAudit = auditText(auditPath);
  await assert.rejects(
    callTool("run_macro", { steps: drySteps(), maxResponseBytes: 4001 }, deps),
    /maxResponseBytes/,
  );
  for (const invalid of [0, -1, 1.5, MAX_RESPONSE_BYTES + 1, "4000", null]) {
    await assert.rejects(callTool("run_macro", { steps: drySteps(), maxResponseBytes: invalid }, deps), /maxResponseBytes/);
  }
  assert.equal(requests.length, beforeRequests);
  assert.equal(auditText(auditPath), beforeAudit);
});

test("C9 dryRun: 超過時は完全なstep reportの最長prefixだけを残す", async (t) => {
  const home = tempDir("dry-run");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { deps, requests, auditPath } = createHarness(home, "write");
  const full = await callTool("run_macro", { steps: drySteps() }, deps);
  const fullBytes = bytes(full);
  const equal = await callTool("run_macro", { steps: drySteps(), maxResponseBytes: fullBytes }, deps);
  assert.deepEqual(equal, full);

  const limited = assertTruncated(
    await callTool("run_macro", { steps: drySteps(), maxResponseBytes: fullBytes - 1 }, deps),
    fullBytes - 1,
  );
  assert.equal(limited.dryRun, true);
  assert.equal(limited.totalSteps, 20);
  assert.ok(expectArray(limited.steps, "limited steps").length < 20);
  assert.equal(limited.tabsOmitted, undefined);

  const envOnly = createHarness(join(home, "env-only"), "write", fullBytes - 1);
  const envLimited = assertTruncated(await callTool("run_macro", { steps: drySteps() }, envOnly.deps), fullBytes - 1);
  assert.equal(envLimited.dryRun, true);
  assert.equal(envOnly.requests.length, 0);

  assert.equal(requests.length, 0);
  assert.equal((auditText(auditPath).match(/run_macro/g) ?? []).length, 3);
});

test("C9 execution: UTF-8実測、同capは不変、tabsを先に省略しても省略stepは実行済み", async (t) => {
  const home = tempDir("execution");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { deps, requests } = createHarness(home, "write");
  const args = { steps: executableSteps(), dryRun: false };
  const full = await callTool("run_macro", args, deps);
  const fullBytes = bytes(full);
  assert.ok(fullBytes > 1000, "multibyte fixture must be large enough");
  const equal = await callTool("run_macro", { ...args, maxResponseBytes: fullBytes }, deps);
  assert.deepEqual(equal, full);

  const fullRecord = expectRecord(full, "full execution result");
  const fullSteps = expectArray(fullRecord.steps, "full steps");
  const { tabs: _tabs, ...withoutTabs } = fullRecord;
  const probe = {
    ...withoutTabs,
    truncated: true,
    completedSteps: fullSteps.length,
    omittedSteps: 0,
    totalSteps: fullSteps.length,
    maxResponseBytes: 0,
    tabsOmitted: true,
  };
  const digitAdjustment = String(fullBytes).length - String(probe.maxResponseBytes).length;
  const cap = bytes(probe) + digitAdjustment;
  assert.ok(cap < fullBytes, "tabs-first fixture must require truncation");
  const tabsLimited = assertTruncated(await callTool("run_macro", { ...args, maxResponseBytes: cap }, deps), cap);
  assert.equal(tabsLimited.tabs, undefined);
  assert.equal(tabsLimited.tabsOmitted, true);
  assert.equal(expectArray(tabsLimited.steps, "tabs-limited steps").length, fullSteps.length);
  assert.equal(tabsLimited.omittedSteps, 0);

  const beforeSideEffectCall = requests.length;
  const stepLimited = assertTruncated(await callTool("run_macro", { ...args, maxResponseBytes: cap - 1 }, deps), cap - 1);
  assert.equal(stepLimited.tabs, undefined);
  assert.ok(expectArray(stepLimited.steps, "step-limited steps").length < fullSteps.length);
  assert.deepEqual(requestCommands(requests.slice(beforeSideEffectCall)), ["tabs/open", "tabs/read", "page/fill", "tabs/close", "tabs/list"]);
});

test("C9 early returns: stepFailed/expectUnmet/budgetExceededも同じ上限を通る", async (t) => {
  const home = tempDir("early");
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const failed = createHarness(join(home, "failed"), "read");
  const failedArgs = {
    steps: [
      { call: "list_tabs", args: {} },
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
    ],
    dryRun: false,
  };
  const failedFull = await callTool("run_macro", failedArgs, failed.deps);
  assert.equal(failedFull.stoppedReason, "stepFailed");
  const failedCap = bytes(failedFull) - 1;
  const failedLimited = assertTruncated(
    await callTool("run_macro", { ...failedArgs, maxResponseBytes: failedCap }, failed.deps),
    failedCap,
  );
  assert.equal(failedLimited.stoppedReason, "stepFailed");

  const expectHarness = createHarness(join(home, "expect"), "write");
  const expectArgs = {
    steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "read_tab", tab: "t1", args: {}, expect: { text: "NOT_PRESENT" } },
    ],
    dryRun: false,
  };
  const expectFull = await callTool("run_macro", expectArgs, expectHarness.deps);
  assert.equal(expectFull.stoppedReason, "expectUnmet");
  const expectCap = bytes(expectFull) - 1;
  const expectLimited = assertTruncated(
    await callTool("run_macro", { ...expectArgs, maxResponseBytes: expectCap }, expectHarness.deps),
    expectCap,
  );
  assert.equal(expectLimited.stoppedReason, "expectUnmet");

  const budget = createHarness(join(home, "budget"), "write", null, [0, 0, 2000]);
  budget.deps.config.macroBudgetSec = 1;
  const budgetArgs = {
    steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "read_tab", tab: "t1", args: {} },
    ],
    dryRun: false,
  };
  const budgetFull = await callTool("run_macro", budgetArgs, budget.deps);
  assert.equal(budgetFull.stoppedReason, "budgetExceeded");
  const budgetCap = bytes(budgetFull) - 1;
  const budgetLimitedHarness = createHarness(join(home, "budget-limited"), "write", null, [0, 0, 2000]);
  budgetLimitedHarness.deps.config.macroBudgetSec = 1;
  const budgetLimited = assertTruncated(
    await callTool("run_macro", { ...budgetArgs, maxResponseBytes: budgetCap }, budgetLimitedHarness.deps),
    budgetCap,
  );
  assert.equal(budgetLimited.stoppedReason, "budgetExceeded");
});

test("C9 tiny cap: 保存macro読込と全静的検査の後、受付監査・browser backendの前に拒否する", async (t) => {
  const home = tempDir("tiny");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { deps, path, requests, auditPath } = createHarness(home, "write");

  await assert.rejects(callTool("run_macro", { macro: "missing", maxResponseBytes: 1 }, deps), /missing|存在|見つから/);
  await addMacro(path, "invalid", [{ call: "not_a_tool", args: {} }]);
  await assert.rejects(callTool("run_macro", { macro: "invalid", maxResponseBytes: 1 }, deps), /既存22工具|call|静的/);
  await addMacro(path, "valid", drySteps());
  await assert.rejects(callTool("run_macro", { macro: "valid", maxResponseBytes: 1 }, deps), /小さすぎ|上限/);
  assert.equal(requests.length, 0);
  assert.equal(auditText(auditPath), "");

  await assert.rejects(callTool("run_macro", { steps: drySteps(), dryRun: false, maxResponseBytes: 1 }, deps), /小さすぎ|上限/);
  assert.equal(requests.length, 0);
  assert.equal(auditText(auditPath), "");
});
