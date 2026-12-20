/**
 * C6 named macro storage and local CLI.
 *
 * Storage is local plaintext at ~/.config/rinka/macros.json (0600). Every operation
 * takes the same lock, validates the complete file, and replaces it by rename.
 * show masks fill and header values unless the local CLI explicitly passes --reveal.
 */

import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { isMacroStep, isRecord } from "./types.ts";
import type { MacroStep } from "./types.ts";

export const MACRO_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export const MACRO_MAX_COUNT = 100;
export const MACRO_MAX_STEPS = 20;
export const MACRO_MAX_BYTES = 1024 * 1024;
export const MACRO_MASK = "***";

export type SavedMacro = {
  name: string;
  steps: MacroStep[];
};

export type MacroStore = {
  version: 1;
  macros: SavedMacro[];
};

export type MacroSummary = {
  name: string;
  stepCount: number;
  mode: string;
};

type LoadedStore = {
  store: MacroStore;
  mode: string | null;
};

type LockHandle = Awaited<ReturnType<typeof open>>;

const errorCode = (error: unknown): string | null =>
  isRecord(error) && typeof error.code === "string" ? error.code : null;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const hasOwn = (value: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key);

const exactKeys = (value: Record<string, unknown>, allowed: string[], required: string[]): boolean => {
  const keys = Object.keys(value);
  return keys.every((key) => allowed.includes(key)) && required.every((key) => hasOwn(value, key));
};

const isValidName = (value: unknown): value is string =>
  typeof value === "string" && MACRO_NAME_RE.test(value);

export const validateMacroName = (name: unknown): string => {
  if (!isValidName(name)) {
    throw new Error("rinka: macro 名前は ^[a-z][a-z0-9_-]{0,63}$ に一致させてください");
  }
  return name;
};

const isStoredStep = (value: unknown): value is MacroStep =>
  isMacroStep(value) &&
  isRecord(value) &&
  exactKeys(value, ["call", "tab", "args", "expect"], ["call", "args"]);

const isSavedMacro = (value: unknown): value is SavedMacro =>
  isRecord(value) &&
  exactKeys(value, ["name", "steps"], ["name", "steps"]) &&
  isValidName(value.name) &&
  Array.isArray(value.steps) &&
  value.steps.length >= 1 &&
  value.steps.length <= MACRO_MAX_STEPS &&
  value.steps.every(isStoredStep);

const parseStore = (value: unknown): MacroStore => {
  if (!isRecord(value) || !exactKeys(value, ["version", "macros"], ["version", "macros"])) {
    throw new Error("rinka: macros.json の最上位は version と macros だけにしてください");
  }
  if (value.version !== 1 || !Array.isArray(value.macros)) {
    throw new Error("rinka: macros.json の version は 1、macros は配列にしてください");
  }
  if (value.macros.length > MACRO_MAX_COUNT) {
    throw new Error(`rinka: macro は ${MACRO_MAX_COUNT} 件までです`);
  }
  const names = new Set<string>();
  const macros: SavedMacro[] = [];
  for (const raw of value.macros) {
    if (isRecord(raw) && Array.isArray(raw.steps) && (raw.steps.length < 1 || raw.steps.length > MACRO_MAX_STEPS)) {
      throw new Error(`rinka: steps は1〜${MACRO_MAX_STEPS}件の配列で指定してください`);
    }
    if (!isSavedMacro(raw)) {
      if (isRecord(raw) && Array.isArray(raw.steps)) {
        const badStep = raw.steps.findIndex((step) => !isStoredStep(step));
        if (badStep >= 0) throw new Error(`rinka: steps[${badStep}] の形が不正です`);
      }
      throw new Error("rinka: macros.json に不正な macro または step があります");
    }
    if (names.has(raw.name)) {
      throw new Error(`rinka: macros.json に重複した名前があります: ${raw.name}`);
    }
    names.add(raw.name);
    macros.push({ name: raw.name, steps: raw.steps });
  }
  return { version: 1, macros };
};

const emptyStore = (): MacroStore => ({ version: 1, macros: [] });

export const macroPathForHome = (homeDir: string): string =>
  join(homeDir, ".config", "rinka", "macros.json");

const ensureDirectory = async (directory: string): Promise<void> => {
  if (!isAbsolute(directory)) {
    throw new Error(`rinka: macro 保存先は絶対pathにしてください: ${directory}`);
  }
  const root = parse(directory).root;
  const parts = directory.slice(root.length).split(sep).filter((part) => part.length > 0);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const st = await lstat(current).catch(async (error: unknown) => {
      if (errorCode(error) !== "ENOENT") throw error;
      await mkdir(current, { mode: 0o700 }).catch((mkdirError: unknown) => {
        if (errorCode(mkdirError) !== "EEXIST") throw mkdirError;
      });
      return lstat(current);
    });
    if (st.isSymbolicLink()) {
      throw new Error(`rinka: symlinkは拒否します: ${current}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`rinka: macro 保存先の親がdirectoryではありません: ${current}`);
    }
  }
};

const inspectFile = async (path: string) => {
  const st = await lstat(path).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (st === null) return null;
  if (st.isSymbolicLink()) {
    throw new Error(`rinka: symlinkは拒否します: ${path}`);
  }
  if (!st.isFile()) {
    throw new Error(`rinka: macro 保存先が通常fileではありません: ${path}`);
  }
  if ((st.mode & 0o777) !== 0o600) {
    throw new Error(`rinka: macro 保存先の権限は0600にしてください: ${path}`);
  }
  if (st.size > MACRO_MAX_BYTES) {
    throw new Error(`rinka: macros.json は1MB（${MACRO_MAX_BYTES} bytes）までです: ${path}`);
  }
  return st;
};

const readStoreUnlocked = async (path: string): Promise<LoadedStore> => {
  const st = await inspectFile(path);
  if (st === null) return { store: emptyStore(), mode: null };
  const text = await readFile(path, "utf8");
  if (Buffer.byteLength(text, "utf8") > MACRO_MAX_BYTES) {
    throw new Error(`rinka: macros.json は1MB（${MACRO_MAX_BYTES} bytes）までです: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`rinka: macros.json のJSONを解釈できません: ${errorMessage(error)}`);
  }
  return { store: parseStore(parsed), mode: "0600" };
};

const writeStoreUnlocked = async (path: string, value: unknown): Promise<void> => {
  const store = parseStore(value);
  const text = `${JSON.stringify(store, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > MACRO_MAX_BYTES) {
    throw new Error(`rinka: macros.json は1MB（${MACRO_MAX_BYTES} bytes）までです`);
  }
  await ensureDirectory(dirname(path));
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  const st = await lstat(path);
  if (st.isSymbolicLink() || !st.isFile() || (st.mode & 0o777) !== 0o600) {
    throw new Error(`rinka: 原子的置き換え後のfile検査に失敗しました: ${path}`);
  }
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

const acquireLock = async (path: string): Promise<LockHandle> => {
  await ensureDirectory(dirname(path));
  const lockPath = `${path}.lock`;
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      return await open(lockPath, "wx", 0o600);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      await sleep(10);
    }
  }
  throw new Error(`rinka: macro lockの待機が上限に達しました: ${lockPath}`);
};

const withLock = async <T>(path: string, action: () => Promise<T>): Promise<T> => {
  if (!isAbsolute(path)) {
    throw new Error(`rinka: macro 保存先は絶対pathにしてください: ${path}`);
  }
  const lock = await acquireLock(path);
  try {
    return await action();
  } finally {
    await lock.close();
    await rm(`${path}.lock`, { force: true });
  }
};

const maskFields = (value: unknown): unknown => {
  if (!Array.isArray(value)) {
    throw new Error("rinka: mask対象の fields は配列にしてください");
  }
  return value.map((field) => {
    if (!isRecord(field) || typeof field.value !== "string") {
      throw new Error("rinka: mask対象の fill field が不正です");
    }
    return { ...field, value: MACRO_MASK };
  });
};

const maskHeaders = (value: unknown): unknown => {
  if (!Array.isArray(value)) {
    throw new Error("rinka: mask対象の headers は配列にしてください");
  }
  return value.map((header) => {
    if (!isRecord(header) || typeof header.value !== "string") {
      throw new Error("rinka: mask対象の header が不正です");
    }
    return { ...header, value: MACRO_MASK };
  });
};

const maskStep = (step: MacroStep): MacroStep => {
  const args: Record<string, unknown> = { ...step.args };
  if (hasOwn(args, "fields")) args.fields = maskFields(args.fields);
  if (hasOwn(args, "headers")) args.headers = maskHeaders(args.headers);
  return { ...step, args };
};

export const maskMacro = (macro: SavedMacro): SavedMacro => ({
  name: macro.name,
  steps: macro.steps.map(maskStep),
});

export const listMacros = async (path: string): Promise<MacroSummary[]> =>
  withLock(path, async () => {
    const loaded = await readStoreUnlocked(path);
    return loaded.store.macros.map((macro) => ({
      name: macro.name,
      stepCount: macro.steps.length,
      mode: loaded.mode ?? "0600",
    }));
  });

/** C8 raw loader shared with showMacro, which masks before returning to MCP. */
export const loadMacro = async (path: string, name: unknown): Promise<SavedMacro> => {
  const validName = validateMacroName(name);
  return withLock(path, async () => {
    const loaded = await readStoreUnlocked(path);
    const macro = loaded.store.macros.find((item) => item.name === validName);
    if (macro === undefined) {
      throw new Error(`rinka: macro が見つかりません: ${validName}`);
    }
    return macro;
  });
};

export const showMacro = async (path: string, name: unknown, reveal = false): Promise<SavedMacro> => {
  const macro = await loadMacro(path, name);
  return reveal ? macro : maskMacro(macro);
};

export const addMacro = async (path: string, name: unknown, steps: unknown): Promise<MacroSummary> => {
  const validName = validateMacroName(name);
  const candidate = parseStore({ version: 1, macros: [{ name: validName, steps }] }).macros[0];
  if (candidate === undefined) throw new Error("rinka: macro stepを検査できません");
  return withLock(path, async () => {
    const loaded = await readStoreUnlocked(path);
    if (loaded.store.macros.some((item) => item.name === validName)) {
      throw new Error(`rinka: macro は既にあります: ${validName}`);
    }
    if (loaded.store.macros.length >= MACRO_MAX_COUNT) {
      throw new Error(`rinka: macro は ${MACRO_MAX_COUNT} 件までです`);
    }
    await writeStoreUnlocked(path, {
      version: 1,
      macros: [...loaded.store.macros, candidate],
    });
    return { name: validName, stepCount: candidate.steps.length, mode: "0600" };
  });
};

export const deleteMacro = async (path: string, name: unknown): Promise<void> => {
  const validName = validateMacroName(name);
  return withLock(path, async () => {
    const loaded = await readStoreUnlocked(path);
    const index = loaded.store.macros.findIndex((item) => item.name === validName);
    if (index < 0) {
      throw new Error(`rinka: macro が見つかりません: ${validName}`);
    }
    await writeStoreUnlocked(path, {
      version: 1,
      macros: loaded.store.macros.filter((item) => item.name !== validName),
    });
  });
};

const readInput = async (path: string): Promise<string> => {
  if (path !== "-") {
    const text = await readFile(path, "utf8");
    if (Buffer.byteLength(text, "utf8") > MACRO_MAX_BYTES) {
      throw new Error(`rinka: macro 入力は1MB（${MACRO_MAX_BYTES} bytes）までです`);
    }
    return text;
  }
  let text = "";
  for await (const chunk of process.stdin) {
    text += String(chunk);
    if (Buffer.byteLength(text, "utf8") > MACRO_MAX_BYTES) {
      throw new Error(`rinka: macro 入力は1MB（${MACRO_MAX_BYTES} bytes）までです`);
    }
  }
  return text;
};

const parseStepsInput = (text: string): unknown => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`rinka: macro 入力のJSONを解釈できません: ${errorMessage(error)}`);
  }
  if (Array.isArray(parsed)) return parsed;
  if (isRecord(parsed) && exactKeys(parsed, ["steps"], ["steps"])) return parsed.steps;
  throw new Error("rinka: macro 入力は steps 配列または {\"steps\": [...]} にしてください");
};

const usage = (): Error => new Error(
  "rinka: usage: macro add NAME [JSON_FILE|-] | macro list | macro show NAME [--reveal] | macro delete NAME",
);

export const macroCli = async (args: string[], path: string): Promise<string> => {
  const command = args[0];
  if (command === "list" && args.length === 1) {
    return JSON.stringify(await listMacros(path), null, 2);
  }
  if (command === "add" && (args.length === 2 || args.length === 3)) {
    const name = validateMacroName(args[1]);
    const steps = parseStepsInput(await readInput(args[2] ?? "-"));
    return JSON.stringify(await addMacro(path, name, steps), null, 2);
  }
  if (command === "show" && (args.length === 2 || args.length === 3)) {
    if (args.length === 3 && args[2] !== "--reveal") throw usage();
    const macro = await showMacro(path, args[1], args[2] === "--reveal");
    return JSON.stringify(macro, null, 2);
  }
  if (command === "delete" && args.length === 2) {
    const name = validateMacroName(args[1]);
    await deleteMacro(path, name);
    return JSON.stringify({ deleted: name }, null, 2);
  }
  throw usage();
};

const invoked = process.argv[1] === undefined ? null : resolve(process.argv[1]);
if (invoked === fileURLToPath(import.meta.url)) {
  try {
    const home = process.env.HOME;
    if (home === undefined || home.length === 0) throw new Error("rinka: HOMEが未設定です");
    const path = process.env.RINKA_MACROS_PATH ?? macroPathForHome(home);
    if (!isAbsolute(path)) throw new Error("rinka: macro 保存先は絶対pathにしてください");
    console.log(await macroCli(process.argv.slice(2), path));
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}
