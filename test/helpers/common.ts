import { mkdtempSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { createAudit } from "../../native-host/src/audit.ts";
import type { AddonBackend } from "../../native-host/src/backend.ts";
import type { Config } from "../../native-host/src/config.ts";
import type { ToolDeps } from "../../native-host/src/tools.ts";
import { isRecord } from "../../native-host/src/types.ts";

export const compareText = (left: string, right: string): number => {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
};

export const expectRecord = (value: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(`テスト内部エラー: ${what}がrecordでない`);
  return value;
};

export const record = (value: unknown): Record<string, unknown> => expectRecord(value, "value");

export const api = (value: unknown, name: string): ((...args: unknown[]) => unknown) => {
  const fn = record(value)[name];
  if (typeof fn !== "function") throw new Error(`test internal: ${name} is not a function`);
  return fn;
};

export const expectString = (value: unknown, what: string): string => {
  if (typeof value !== "string") throw new Error(`テスト内部エラー: ${what}が文字列でない`);
  return value;
};

export const expectArray = (value: unknown, what: string): unknown[] => {
  if (!Array.isArray(value)) throw new Error(`テスト内部エラー: ${what}が配列でない`);
  return value;
};

export const callApi = (api: Record<string, unknown>, name: string, args: unknown[]): unknown => {
  const fn = api[name];
  if (typeof fn !== "function") throw new Error(`テスト内部エラー: ${name}が関数でない`);
  return fn(...args);
};

export const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

export const testConfig = (home: string, overrides: Partial<Config> = {}): Config => ({
  host: "127.0.0.1",
  port: 0,
  token: "x".repeat(40),
  readMaxBytes: 65536,
  screenshotMaxBytes: 4194304,
  historyMaxRows: 20,
  auditPath: join(home, "audit.jsonl"),
  macrosPath: join(home, "macros.json"),
  macroAdmin: false,
  writeTimeoutSec: 1800,
  sudoFill: false,
  sudoFillUrls: [],
  fillMaxBytes: 4096,
  macroBudgetSec: 300,
  sliceChars: 100000,
  macroMaxResponseBytes: null,
  ...overrides,
});

export const testDeps = (
  backend: AddonBackend,
  config: Config,
  auditPath: string,
  timestamp: string,
): ToolDeps => ({
  config,
  audit: createAudit(auditPath, () => timestamp),
  backend,
  now: () => 0,
});

export const testDepsForHome = (home: string, timestamp: string) =>
  (backend: AddonBackend, name: string): ToolDeps => testDeps(
    backend,
    testConfig(home),
    join(home, `${name}.jsonl`),
    timestamp,
  );

export const grantAreas = (backend: AddonBackend, areas: unknown): void => {
  backend.onMessage({ t: "capabilities", dataCollection: [], storageAreas: areas });
};

export type OutgoingRequest = {
  id: number;
  cmd: string;
  args: Record<string, unknown>;
};

export const parseOutgoingRequest = (outgoing: Record<string, unknown>, label: string): OutgoingRequest => {
  const id = outgoing.id;
  const cmd = outgoing.cmd;
  const args = isRecord(outgoing.args) ? outgoing.args : {};
  if (typeof id !== "number" || typeof cmd !== "string") {
    throw new Error(`${label}: invalid outgoing request`);
  }
  return { id, cmd, args };
};

const currentUid = (): number => typeof process.getuid === "function" ? process.getuid() : 0;

export const testPathPolicy = (path: string, uid: number): { owned: boolean; writeMask: number; replaceable: boolean } => {
  // auto-allocate-uidsではsandbox内のNix storeがnobody所有になる。canonical store pathだけで、
  // ownerを含む全write bitを拒否する。store外の所有者検査とgroup/other-write検査は変えない。
  const nixStore = path.startsWith("/nix/store/");
  return {
    owned: uid === 0 || uid === currentUid() || nixStore,
    writeMask: nixStore ? 0o222 : 0o022,
    replaceable: !nixStore,
  };
};

const checkedExecutable = (path: string): string => {
  const resolved = realpathSync(path);
  const stat = statSync(resolved);
  const policy = testPathPolicy(resolved, stat.uid);
  if (!stat.isFile() || !policy.owned || (stat.mode & policy.writeMask) !== 0 || (stat.mode & 0o111) === 0) {
    throw new Error(`test executableは固定所有者・非group/other-write・実行可能である必要があります: ${path}`);
  }
  return resolved;
};

export const findExecutable = (name: string): string => {
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) throw new Error(`test executable名が不正です: ${name}`);
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (directory === "") continue;
    const candidate = join(directory, name);
    try {
      return checkedExecutable(candidate);
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") continue;
      throw error;
    }
  }
  throw new Error(`testに必要なcommandが見つかりません: ${name}`);
};

export const fixedBash = (): string => findExecutable("bash");

const inspectTestDirectory = (path: string): { resolved: string; safe: boolean; replaceable: boolean } => {
  const resolved = realpathSync(path);
  const stat = statSync(resolved);
  const policy = testPathPolicy(resolved, stat.uid);
  const directory = stat.isDirectory();
  return {
    resolved,
    safe: directory && policy.owned && (stat.mode & policy.writeMask) === 0,
    replaceable: directory && policy.owned && policy.replaceable && (stat.mode & 0o022) !== 0,
  };
};

const unsafeTestDirectory = (path: string): Error =>
  new Error(`test PATH directoryは固定所有者・非group/other-writeである必要があります: ${path}`);

export const safeTestPath = (path: string): string => {
  const inspected = inspectTestDirectory(path);
  if (!inspected.safe) throw unsafeTestDirectory(path);
  return inspected.resolved;
};

const safeNodeDirectory = (nodePath: string): string => {
  const directory = mkdtempSync(join(tmpdir(), "rinka-test-node-"));
  symlinkSync(checkedExecutable(nodePath), join(directory, "node"));
  return safeTestPath(directory);
};

export const fixedPath = (path = process.env.PATH ?? "", nodePath = process.execPath): string => {
  const nodeDirectory = realpathSync(dirname(nodePath));
  const directories = path.split(delimiter).filter((directory) => directory !== "").flatMap((directory) => {
    let inspected: ReturnType<typeof inspectTestDirectory>;
    try {
      inspected = inspectTestDirectory(directory);
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") return [];
      throw error;
    }
    if (inspected.resolved === nodeDirectory && inspected.replaceable) {
      return [safeNodeDirectory(nodePath)];
    }
    if (!inspected.safe) throw unsafeTestDirectory(directory);
    return [inspected.resolved];
  });
  if (directories.length === 0) throw new Error("test PATHが空です");
  return directories.join(delimiter);
};

export const fixedTestEnvironment = (home: string): Record<string, string> => ({
  HOME: home,
  PATH: fixedPath(),
});
