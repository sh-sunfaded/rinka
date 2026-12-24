/** C6 named macro: local plaintext storage, CLI, mask, limits and fail-closed file handling. */

import { test } from "node:test";
import { compareText, fixedBash, fixedPath, fixedTestEnvironment, testPathPolicy } from "./helpers/common.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { validateEnvironment } from "../native-host/src/config.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "native-host", "install", "rinka-host.sh");
const loadMacros = () => import("../native-host/src/macros.ts");

const tempDir = (name: string): string => mkdtempSync(join(tmpdir(), `rinka-c6-${name}-`));
const pathFor = (home: string): string => join(home, ".config", "rinka", "macros.json");
const simpleSteps = () => [{ call: "list_tabs", args: {} }];
const secretSteps = () => [
  { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
  { call: "page_fill", tab: "t1", args: { fields: [{ selector: "#q", value: "fill-secret-value" }] } },
  { call: "fetch_url", args: { url: "https://example.invalid/", headers: [{ name: "Authorization", value: "header-secret-value" }] } },
];

const writeStore = (path: string, store: unknown): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
};

const runCli = (home: string, args: string[], input?: string) => {
  return spawnSync(fixedBash(), [SCRIPT, "macro", ...args], {
    env: fixedTestEnvironment(home), input, encoding: "utf8",
  });
};

test("C6 module: CRUD、0600、名前規則、重複と不存在をfail-closedで扱う", async () => {
  const m = await loadMacros();
  const home = tempDir("crud");
  const path = pathFor(home);
  assert.deepEqual(await m.listMacros(path), []);
  assert.deepEqual(await m.addMacro(path, "demo", simpleSteps()), { name: "demo", stepCount: 1, mode: "0600" });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(await m.listMacros(path), [{ name: "demo", stepCount: 1, mode: "0600" }]);
  assert.deepEqual(await m.showMacro(path, "demo", true), { name: "demo", steps: simpleSteps() });
  await assert.rejects(m.addMacro(path, "demo", simpleSteps()), /既に/);
  for (const name of ["", "1demo", "Demo", "-demo", "_demo", "a".repeat(65), "a b", "a/b"]) {
    await assert.rejects(m.addMacro(path, name, simpleSteps()), /名前/);
  }
  assert.equal(m.validateMacroName("a".repeat(64)), "a".repeat(64));
  assert.equal(m.validateMacroName("a_b-c9"), "a_b-c9");
  await m.deleteMacro(path, "demo");
  assert.deepEqual(await m.listMacros(path), []);
  await assert.rejects(m.showMacro(path, "demo"), /見つかりません/);
  await assert.rejects(m.deleteMacro(path, "demo"), /見つかりません/);
});

test("C6 module: showはfill値とheader値を既定maskし、明示revealだけで原文を返す", async () => {
  const m = await loadMacros();
  const path = pathFor(tempDir("mask"));
  await m.addMacro(path, "secret", secretSteps());
  const masked = await m.showMacro(path, "secret");
  assert.deepEqual(masked, {
    name: "secret",
    steps: [
      { call: "open_tab", tab: "t1", args: { url: "https://example.invalid/" } },
      { call: "page_fill", tab: "t1", args: { fields: [{ selector: "#q", value: "***" }] } },
      { call: "fetch_url", args: { url: "https://example.invalid/", headers: [{ name: "Authorization", value: "***" }] } },
    ],
  });
  const maskedText = JSON.stringify(masked);
  assert.ok(!maskedText.includes("fill-secret-value"));
  assert.ok(!maskedText.includes("header-secret-value"));
  assert.ok(!JSON.stringify(await m.listMacros(path)).includes("secret-value"));
  assert.deepEqual(await m.showMacro(path, "secret", true), { name: "secret", steps: secretSteps() });
});

test("C6 module: 100 macros、20 steps、1MBと不正stepを拒否する", async () => {
  const m = await loadMacros();
  const path = pathFor(tempDir("limits"));
  await assert.rejects(m.addMacro(path, "empty", []), /1〜20/);
  await assert.rejects(m.addMacro(path, "many", Array.from({ length: 21 }, () => ({ call: "list_tabs", args: {} }))), /1〜20/);
  await assert.rejects(m.addMacro(path, "bad", [{ call: "list_tabs" }]), /steps\[0\]/);
  for (let i = 0; i < 100; i += 1) {
    await m.addMacro(path, `m${i}`, simpleSteps());
  }
  assert.equal((await m.listMacros(path)).length, 100);
  await assert.rejects(m.addMacro(path, "overflow", simpleSteps()), /100/);
  const bigPath = pathFor(tempDir("bytes"));
  await assert.rejects(m.addMacro(bigPath, "big", [{ call: "list_tabs", args: { padding: "x".repeat(1024 * 1024) } }]), /1MB/);
  assert.equal(existsSync(bigPath), false);
});

test("C6 module: symlinkと0600以外の権限を拒否し、対象を変更しない", async () => {
  const m = await loadMacros();
  const home = tempDir("symlink");
  const path = pathFor(home);
  const outside = join(home, "outside.json");
  writeStore(outside, { version: 1, macros: [] });
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(outside, path);
  const before = readFileSync(outside, "utf8");
  await assert.rejects(m.listMacros(path), /symlink/);
  await assert.rejects(m.addMacro(path, "demo", simpleSteps()), /symlink/);
  assert.equal(readFileSync(outside, "utf8"), before);

  const modePath = pathFor(tempDir("mode"));
  writeStore(modePath, { version: 1, macros: [] });
  chmodSync(modePath, 0o644);
  const modeBefore = readFileSync(modePath, "utf8");
  await assert.rejects(m.listMacros(modePath), /0600/);
  await assert.rejects(m.addMacro(modePath, "demo", simpleSteps()), /0600/);
  assert.equal(readFileSync(modePath, "utf8"), modeBefore);

  const parentHome = tempDir("parent");
  const realDir = join(parentHome, "real");
  mkdirSync(realDir, { recursive: true });
  mkdirSync(join(parentHome, ".config"), { recursive: true });
  symlinkSync(realDir, join(parentHome, ".config", "rinka"));
  await assert.rejects(m.listMacros(pathFor(parentHome)), /symlink/);
});

test("C6 module: 破損fileは読込も更新も拒否し、原文を保持する", async () => {
  const m = await loadMacros();
  const path = pathFor(tempDir("corrupt"));
  const cases = [
    "{not json\n",
    `${JSON.stringify({ version: 2, macros: [] })}\n`,
    `${JSON.stringify({ version: 1, macros: [], extra: true })}\n`,
    `${JSON.stringify({ version: 1, macros: [{ name: "Bad", steps: simpleSteps() }] })}\n`,
    `${JSON.stringify({ version: 1, macros: [{ name: "dup", steps: simpleSteps() }, { name: "dup", steps: simpleSteps() }] })}\n`,
    `${JSON.stringify({ version: 1, macros: [{ name: "empty", steps: [] }] })}\n`,
  ];
  for (const content of cases) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { mode: 0o600 });
    chmodSync(path, 0o600);
    await assert.rejects(m.listMacros(path));
    await assert.rejects(m.showMacro(path, "demo"));
    await assert.rejects(m.deleteMacro(path, "demo"));
    await assert.rejects(m.addMacro(path, "new", simpleSteps()));
    assert.equal(readFileSync(path, "utf8"), content);
  }
  const big = `{"version":1,"macros":[],"padding":"${"x".repeat(1024 * 1024)}"}`;
  writeFileSync(path, big, { mode: 0o600 });
  chmodSync(path, 0o600);
  await assert.rejects(m.listMacros(path), /1MB/);
  assert.equal(readFileSync(path, "utf8"), big);
});

test("C6 module: 同時addはlockと原子的置き換えでlost updateと一時fileを残さない", async () => {
  const m = await loadMacros();
  const path = pathFor(tempDir("concurrent"));
  await Promise.all(Array.from({ length: 16 }, (_, i) => m.addMacro(path, `m${i}`, simpleSteps())));
  const listed = await m.listMacros(path);
  assert.equal(listed.length, 16);
  assert.deepEqual(listed.map((item) => item.name).sort(compareText), Array.from({ length: 16 }, (_, i) => `m${i}`).sort(compareText));
  const same = await Promise.allSettled([m.addMacro(path, "same", simpleSteps()), m.addMacro(path, "same", simpleSteps())]);
  assert.equal(same.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(same.filter((item) => item.status === "rejected").length, 1);
  assert.equal((await m.listMacros(path)).length, 17);
  assert.deepEqual(readdirSync(dirname(path)), ["macros.json"]);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("C6 PATH: 存在しないdirectoryを除き、既存directoryへ実pathを返す", () => {
  const pathRoot = tempDir("missing-path");
  const systemBin = join(pathRoot, "system-bin");
  const missingBin = join(pathRoot, "missing-bin");
  mkdirSync(systemBin);
  const rewritten = fixedPath([missingBin, systemBin].join(delimiter), process.execPath);
  assert.deepEqual(rewritten.split(delimiter), [realpathSync(systemBin)]);
  assert.throws(() => fixedPath(missingBin, process.execPath), /test PATHが空です/);
});

test("C6 PATH: read-only Nix storeだけ所有者例外を許し、store外とwrite bitを拒否する", () => {
  const store = testPathPolicy("/nix/store/hash-bash/bin/bash", 65534);
  assert.equal(store.owned, true);
  assert.equal(store.writeMask, 0o222);
  assert.equal(store.replaceable, false);
  assert.equal(0o555 & store.writeMask, 0);
  assert.notEqual(0o755 & store.writeMask, 0, "owner writeもNix storeでは拒否する");
  assert.equal(testPathPolicy(join(tmpdir(), "bash"), 65534).owned, false, "store外のnobody所有を許さない");
  assert.equal(testPathPolicy("/nix/store-evil/bash", 65534).owned, false, "prefixが一致するだけのpathを許さない");
  assert.equal(testPathPolicy(join(tmpdir(), "bash"), 0).owned, true);
  const local = testPathPolicy(join(tmpdir(), "bin"), process.getuid?.() ?? 0);
  assert.equal(local.owned, true);
  assert.equal(local.writeMask, 0o022);
  assert.equal(local.replaceable, true);
});

test("C6 CLI: macro add/list/show/deleteと--revealを一時HOMEで往復する", () => {
  const pathRoot = tempDir("hosted-node");
  const hostedBin = join(pathRoot, "hosted-bin");
  const systemBin = join(pathRoot, "system-bin");
  const otherUnsafeBin = join(pathRoot, "other-unsafe-bin");
  mkdirSync(hostedBin);
  mkdirSync(systemBin);
  mkdirSync(otherUnsafeBin);
  const hostedNode = join(hostedBin, "node");
  writeFileSync(hostedNode, "test node\n", { mode: 0o755 });
  chmodSync(hostedNode, 0o755);
  chmodSync(hostedBin, 0o775);
  chmodSync(otherUnsafeBin, 0o775);
  const rewritten = fixedPath([hostedBin, systemBin].join(delimiter), hostedNode);
  const rewrittenDirectories = rewritten.split(delimiter);
  assert.ok(!rewrittenDirectories.includes(hostedBin), "group-writeのNode dirをPATHへ残さない");
  assert.ok(rewrittenDirectories.includes(systemBin));
  const safeNodeBin = rewrittenDirectories.find((directory) => existsSync(join(directory, "node")));
  assert.ok(safeNodeBin, "現在のNodeへ張り直す安全なsymlink dirが必要です");
  assert.equal(statSync(safeNodeBin).mode & 0o022, 0);
  assert.equal(realpathSync(join(safeNodeBin, "node")), realpathSync(hostedNode));
  assert.throws(
    () => fixedPath([otherUnsafeBin, systemBin].join(delimiter), hostedNode),
    /固定所有者・非group\/other-write/,
    "Node以外のgroup-write dirは引き続き拒否する",
  );

  const home = tempDir("cli");
  const path = pathFor(home);
  const added = runCli(home, ["add", "demo", "-"], JSON.stringify({ steps: secretSteps() }));
  assert.equal(added.status, 0, added.stderr);
  assert.deepEqual(JSON.parse(added.stdout), { name: "demo", stepCount: 3, mode: "0600" });
  assert.equal(statSync(path).mode & 0o777, 0o600);

  const listed = runCli(home, ["list"]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout), [{ name: "demo", stepCount: 3, mode: "0600" }]);
  assert.ok(!listed.stdout.includes("secret-value"));

  const shown = runCli(home, ["show", "demo"]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(!shown.stdout.includes("fill-secret-value"));
  assert.ok(!shown.stdout.includes("header-secret-value"));
  assert.ok(shown.stdout.includes('"***"'));

  const revealed = runCli(home, ["show", "demo", "--reveal"]);
  assert.equal(revealed.status, 0, revealed.stderr);
  assert.ok(revealed.stdout.includes("fill-secret-value"));
  assert.ok(revealed.stdout.includes("header-secret-value"));

  const deleted = runCli(home, ["delete", "demo"]);
  assert.equal(deleted.status, 0, deleted.stderr);
  assert.deepEqual(JSON.parse(deleted.stdout), { deleted: "demo" });
  const empty = runCli(home, ["list"]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), []);

  writeFileSync(path, "{broken\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  const broken = runCli(home, ["add", "new", "-"], JSON.stringify({ steps: simpleSteps() }));
  assert.notEqual(broken.status, 0);
  assert.equal(readFileSync(path, "utf8"), "{broken\n");
});

test("C6 config: macrosPathは既定と絶対path overrideを持ち、相対pathを拒否する", () => {
  const home = tempDir("config");
  const token = "x".repeat(40);
  assert.equal(validateEnvironment({ RINKA_TOKEN: token }, home).macrosPath, pathFor(home));
  const custom = join(home, "custom-macros.json");
  assert.equal(validateEnvironment({ RINKA_TOKEN: token, RINKA_MACROS_PATH: custom }, home).macrosPath, custom);
  assert.throws(() => validateEnvironment({ RINKA_TOKEN: token, RINKA_MACROS_PATH: "relative.json" }, home), /絶対path/);
});
