/**
 * A5: 再現可能な配布物 build、archive保安、secret scan。
 * distribution-tests.ts からimportし、外部commandと実署名を使わずに検査する。
 */

import { test } from "node:test";
import { compareText } from "./helpers/common.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { buildExtensionXpi, buildXpi, readCentralDirectory } from "../tools/build-xpi.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = JSON.parse(readFileSync(join(ROOT, "extension", "manifest.json"), "utf8")).version;
const XPI_NAME = `rinka-${VERSION}.xpi`;
const NATIVE_NAME = `rinka-native-${VERSION}.tar.gz`;
const SOURCE_NAME = `rinka-${VERSION}-source.zip`;
const OUTPUT_NAMES = [NATIVE_NAME, SOURCE_NAME, XPI_NAME, "SHA256SUMS"].sort(compareText);

const loadBuilder = () => import("../tools/build-distribution.ts");

const read = (relativePath: string): string => {
  const path = join(ROOT, relativePath);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};

const requireTerms = (text: string, terms: readonly string[], what: string): void => {
  for (const term of terms) {
    assert.ok(text.includes(term), `${what}に「${term}」の説明がありません`);
  }
};

const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

const copyRoot = (): string => {
  const parent = mkdtempSync(join(tmpdir(), "rinka-a5-root-"));
  const target = join(parent, "repo");
  cpSync(ROOT, target, {
    recursive: true,
    filter: (source: string): boolean => {
      const rel = relative(ROOT, source);
      if (rel === "") return true;
      if (rel === ".git" || rel.startsWith(`.git${sep}`)) return false;
      if (rel === "dist" || rel.startsWith(`dist${sep}`)) return false;
      if (/^extension\/icons\/icon-.*\.png$/.test(rel)) return false;
      if (rel === "store" || rel.startsWith(`store${sep}`)) return false;
      return true;
    },
  });
  return target;
};

const zipEntry = (zip: Buffer, name: string): Buffer => {
  const record = readCentralDirectory(zip).find((candidate) => candidate.name === name);
  assert.ok(record, `ZIPに${name}がありません`);
  const lfh = record.offset;
  assert.equal(zip.readUInt32LE(lfh), 0x04034b50);
  const dataStart = lfh + 30 + zip.readUInt16LE(lfh + 26) + zip.readUInt16LE(lfh + 28);
  return zip.subarray(dataStart, dataStart + record.size);
};

type TarEntry = {
  name: string;
  mode: number;
  uid: number;
  gid: number;
  size: number;
  mtime: number;
  type: string;
  data: Buffer;
};

const beforeNul = (text: string): string => {
  const end = text.indexOf("\0");
  return end < 0 ? text : text.slice(0, end);
};

const octal = (header: Buffer, start: number, length: number): number => {
  const text = beforeNul(header.subarray(start, start + length).toString("ascii")).trim();
  return text === "" ? 0 : Number.parseInt(text, 8);
};

const field = (header: Buffer, start: number, length: number): string =>
  beforeNul(header.subarray(start, start + length).toString("utf8"));

const parseTarGz = (path: string): TarEntry[] => {
  const tar = gunzipSync(readFileSync(path));
  const entries: TarEntry[] = [];
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((value) => value === 0)) break;
    assert.equal(header.subarray(257, 263).toString("ascii"), "ustar\0");
    const checksum = octal(header, 148, 8);
    const copy = Buffer.from(header);
    copy.fill(0x20, 148, 156);
    const actual = copy.reduce((sum, value) => sum + value, 0);
    assert.equal(actual, checksum, "tar headerのchecksumが不一致です");
    const name = field(header, 0, 100);
    const prefix = field(header, 345, 155);
    const size = octal(header, 124, 12);
    const dataStart = offset + 512;
    assert.ok(dataStart + size <= tar.length, "tar dataが短すぎます");
    entries.push({
      name: prefix === "" ? name : `${prefix}/${name}`,
      mode: octal(header, 100, 8),
      uid: octal(header, 108, 8),
      gid: octal(header, 116, 8),
      size,
      mtime: octal(header, 136, 12),
      type: String.fromCharCode(header[156]),
      data: tar.subarray(dataStart, dataStart + size),
    });
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
};

const sums = (outDir: string): Map<string, string> => {
  const result = new Map<string, string>();
  const lines = readFileSync(join(outDir, "SHA256SUMS"), "utf8").trim().split("\n");
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  ([^/]+)$/.exec(line);
    assert.ok(match, `SHA256SUMSの行が不正です: ${line}`);
    result.set(match[2], match[1]);
  }
  return result;
};

test("A5: 二度buildがbyte一致し、SHA256SUMSが3成果物だけを覆う", async () => {
  const builder = await loadBuilder();
  const outA = mkdtempSync(join(tmpdir(), "rinka-a5-deterministic-a-"));
  const outB = mkdtempSync(join(tmpdir(), "rinka-a5-deterministic-b-"));
  const resultA = builder.buildDistribution(ROOT, outA);
  const resultB = builder.buildDistribution(ROOT, outB);
  assert.equal(resultA.version, VERSION);
  assert.equal(resultB.version, VERSION);
  assert.deepEqual(readdirSync(outA).sort(compareText), OUTPUT_NAMES);
  assert.deepEqual(readdirSync(outB).sort(compareText), OUTPUT_NAMES);
  for (const name of OUTPUT_NAMES) {
    assert.ok(readFileSync(join(outA, name)).equals(readFileSync(join(outB, name))), `${name}が非決定論的です`);
  }
  const checksums = sums(outA);
  assert.deepEqual([...checksums.keys()].sort(compareText), [NATIVE_NAME, SOURCE_NAME, XPI_NAME].sort(compareText));
  for (const [name, digest] of checksums) {
    assert.equal(digest, sha256(readFileSync(join(outA, name))), `${name}のSHA-256が不一致です`);
  }
  assert.ok(!existsSync(join(outA, "SHA256SUMS.minisig")), "A5が署名fileを作ってはいけません");
});

test("A5: local fileと生成物と出力directoryをarchiveから排除し、再buildも再帰しない", async () => {
  const builder = await loadBuilder();
  const root = copyRoot();
  const localFiles = ["token", "audit.jsonl", "macros.json", ".env", "local-settings.json"];
  for (const name of localFiles) writeFileSync(join(root, name), "LOCAL-ONLY-NO-DISTRIBUTE\n");
  writeFileSync(join(root, "extension", "icons", "icon-999.png"), "GENERATED-NO-SOURCE\n");
  const outDir = join(root, "dist");
  const nested = join(outDir, "nested");
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, "old.txt"), "OLD-OUTPUT\n");
  builder.buildDistribution(root, outDir);
  const first = OUTPUT_NAMES.map((name) => sha256(readFileSync(join(outDir, name))));
  builder.buildDistribution(root, outDir);
  const second = OUTPUT_NAMES.map((name) => sha256(readFileSync(join(outDir, name))));
  assert.deepEqual(second, first, "出力directoryを再読み込みして非決定論的になりました");
  const source = readFileSync(join(outDir, SOURCE_NAME));
  const sourceNames = readCentralDirectory(source).map((record) => record.name);
  const nativeNames = parseTarGz(join(outDir, NATIVE_NAME)).map((entry) => entry.name);
  for (const name of [...sourceNames, ...nativeNames]) {
    assert.ok(!/(?:^|\/)(?:token|audit\.jsonl|macros\.json|\.env|local-settings\.json|old\.txt)$/.test(name), `排除対象がarchiveにあります: ${name}`);
    assert.ok(!name.includes("/dist/"), `出力directoryがsourceにあります: ${name}`);
    assert.ok(!name.endsWith("icon-999.png"), "生成PNGがsourceにあります");
  }
});

test("A5: 疑似secretをfail-closedで検出し、errorもCLIも値を表示しない", async () => {
  const builder = await loadBuilder();
  const root = copyRoot();
  const pseudo = ["pk_live_", "0123456789abcdef", "0123456789abcdef"].join("");
  writeFileSync(join(root, "extension", "leak.js"), `const api_key = "${pseudo}";\n`);
  const outDir = join(root, "dist");
  assert.throws(
    () => builder.buildDistribution(root, outDir),
    (error: unknown): boolean => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes("extension/leak.js"));
      assert.ok(error.message.includes("credential-assignment"));
      assert.ok(!error.message.includes(pseudo), "errorにsecret値が出ました");
      return true;
    },
  );
  const cli = spawnSync(process.execPath, [
    "--experimental-strip-types",
    "--no-warnings",
    join(root, "tools", "build-distribution.ts"),
    outDir,
  ], { cwd: root, encoding: "utf8", timeout: 30000 });
  assert.notEqual(cli.status, 0, "secret混入時もCLIが成功しました");
  const output = `${cli.stdout}\n${cli.stderr}`;
  assert.ok(output.includes("extension/leak.js"), "検出pathがありません");
  assert.ok(output.includes("credential-assignment"), "検出ruleがありません");
  assert.ok(!output.includes(pseudo), "CLI出力にsecret値が出ました");
  assert.ok(!existsSync(join(outDir, XPI_NAME)), "失敗後にXPIを残してはいけません");
});

test("A5: ZIPのpath traversal・絶対path・backslash・重複を拒否する", () => {
  const invalid = ["../escape", "/absolute", "a\\b", "a/./b", "a//b", "a/\u0000b"];
  for (const name of invalid) {
    assert.throws(() => buildXpi([{ name, data: Buffer.from("x") }]), /archive path/i, name);
  }
  assert.throws(
    () => buildXpi([
      { name: "same.txt", data: Buffer.from("a") },
      { name: "same.txt", data: Buffer.from("b") },
    ]),
    /duplicate/i,
  );
  assert.doesNotThrow(() => buildXpi([{ name: "dir/file.txt", data: Buffer.from("x") }]));
});

test("A5: source/output symlinkと既存署名をfail-closedで扱う", async () => {
  const builder = await loadBuilder();
  const root = copyRoot();
  symlinkSync("background.js", join(root, "extension", "linked.js"));
  assert.throws(() => builder.buildDistribution(root, join(root, "dist")), /symlink/i);
  const cleanRoot = copyRoot();
  const outParent = mkdtempSync(join(tmpdir(), "rinka-a5-out-link-"));
  const outTarget = mkdtempSync(join(tmpdir(), "rinka-a5-out-target-"));
  const outLink = join(outParent, "dist");
  symlinkSync(outTarget, outLink, "dir");
  assert.throws(() => builder.buildDistribution(cleanRoot, outLink), /symlink/i);

  const linkedRoot = copyRoot();
  const linkedOut = join(linkedRoot, "dist");
  const outside = mkdtempSync(join(tmpdir(), "rinka-a5-outside-"));
  const victim = join(outside, "victim.txt");
  writeFileSync(victim, "DO-NOT-CHANGE\n");
  mkdirSync(linkedOut);
  symlinkSync(victim, join(linkedOut, XPI_NAME));
  assert.throws(() => builder.buildDistribution(linkedRoot, linkedOut), /symlink/i);
  assert.equal(readFileSync(victim, "utf8"), "DO-NOT-CHANGE\n", "出力symlinkの向き先を変更しました");

  const signedRoot = copyRoot();
  const signedOut = join(signedRoot, "dist");
  mkdirSync(signedOut);
  const signature = join(signedOut, "SHA256SUMS.minisig");
  writeFileSync(signature, "EXISTING-SIGNATURE\n");
  assert.throws(() => builder.buildDistribution(signedRoot, signedOut), /minisig|signature|署名/i);
  assert.equal(readFileSync(signature, "utf8"), "EXISTING-SIGNATURE\n", "既存署名を削除または変更しました");

  const cliRoot = copyRoot();
  const outsideOutput = mkdtempSync(join(tmpdir(), "rinka-a5-cli-outside-"));
  const distributionCli = spawnSync(process.execPath, [
    "--experimental-strip-types",
    "--no-warnings",
    join(cliRoot, "tools", "build-distribution.ts"),
    outsideOutput,
  ], { cwd: cliRoot, encoding: "utf8", timeout: 30000 });
  assert.notEqual(distributionCli.status, 0, "CLIがcwd外の出力pathを受け付けました");
  assert.ok(!existsSync(join(outsideOutput, XPI_NAME)), "cwd外へ配布物を書きました");
  const xpiCli = spawnSync(process.execPath, [
    "--experimental-strip-types",
    "--no-warnings",
    join(cliRoot, "tools", "build-xpi.ts"),
    outsideOutput,
  ], { cwd: cliRoot, encoding: "utf8", timeout: 30000 });
  assert.notEqual(xpiCli.status, 0, "XPI CLIがcwd外の出力pathを受け付けました");
  assert.ok(!existsSync(join(outsideOutput, XPI_NAME)), "cwd外へXPIを書きました");
});

test("A5: XPI builderも未存在nested出力を作り、output symlink祖先とfileを拒否する", () => {
  const root = copyRoot();
  const nested = join(root, "var", "tmp", "xpi");
  const nestedPath = buildExtensionXpi(root, nested);
  assert.ok(existsSync(nestedPath), "cwd内の未存在nested出力を作成できません");

  const outside = mkdtempSync(join(tmpdir(), "rinka-a5-xpi-outside-"));
  const linked = join(root, "linked-output");
  symlinkSync(outside, linked, "dir");
  assert.throws(() => buildExtensionXpi(root, join(linked, "escaped")), /symlink/i);
  assert.equal(existsSync(join(outside, "escaped", XPI_NAME)), false, "symlink祖先の向こうへXPIを書きました");

  const fileRoot = copyRoot();
  const fileOut = join(fileRoot, "dist");
  mkdirSync(fileOut);
  const victimDirectory = mkdtempSync(join(tmpdir(), "rinka-a5-xpi-victim-"));
  const victim = join(victimDirectory, "victim.txt");
  writeFileSync(victim, "DO-NOT-CHANGE\n");
  symlinkSync(victim, join(fileOut, XPI_NAME));
  assert.throws(() => buildExtensionXpi(fileRoot, fileOut), /symlink/i);
  assert.equal(readFileSync(victim, "utf8"), "DO-NOT-CHANGE\n", "出力file symlinkの向き先を変更しました");
});

test("A5: XPI builderはmanifest.versionを単一path componentに制限する", () => {
  const root = copyRoot();
  const manifestPath = join(root, "extension", "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.version = "x/../../escaped";
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const outDir = join(root, "dist");
  assert.throws(() => buildExtensionXpi(root, outDir), /safe single path component/);
  assert.equal(existsSync(join(root, "escaped.xpi")), false, "versionのpath traversalで出力directoryの外へ書きました");
});

test("A5: source rootのsymlink祖先を拒否する", async () => {
  const builder = await loadBuilder();
  const root = copyRoot();
  const aliasParent = mkdtempSync(join(tmpdir(), "rinka-a5-source-ancestor-"));
  symlinkSync(dirname(root), join(aliasParent, "source-parent"), "dir");
  const aliasedRoot = join(aliasParent, "source-parent", basename(root));
  assert.throws(
    () => builder.buildDistribution(aliasedRoot, join(aliasParent, "out")),
    /symlink/i,
  );
});

test("A5: custom outputへ至るsymlink祖先と再帰取り込みを拒否する", async () => {
  const builder = await loadBuilder();
  const root = copyRoot();
  const actualOutput = join(root, "custom-output");
  mkdirSync(actualOutput);
  writeFileSync(join(actualOutput, "old.txt"), "OLD-OUTPUT\n");
  const aliasParent = mkdtempSync(join(tmpdir(), "rinka-a5-output-ancestor-"));
  symlinkSync(root, join(aliasParent, "root-alias"), "dir");
  const aliasedOutput = join(aliasParent, "root-alias", "custom-output");
  assert.throws(() => builder.buildDistribution(root, aliasedOutput), /symlink/i);
  assert.equal(readFileSync(join(actualOutput, "old.txt"), "utf8"), "OLD-OUTPUT\n");

  const directRoot = copyRoot();
  const directOutput = join(directRoot, "custom-output");
  mkdirSync(directOutput);
  writeFileSync(join(directOutput, "old.txt"), "OLD-OUTPUT\n");
  builder.buildDistribution(directRoot, directOutput);
  const first = OUTPUT_NAMES.map((name) => sha256(readFileSync(join(directOutput, name))));
  builder.buildDistribution(directRoot, directOutput);
  const second = OUTPUT_NAMES.map((name) => sha256(readFileSync(join(directOutput, name))));
  assert.deepEqual(second, first, "custom output directory was read back into the source");
  const sourceNames = readCentralDirectory(readFileSync(join(directOutput, SOURCE_NAME))).map((record) => record.name);
  assert.ok(sourceNames.every((name) => !name.endsWith("/old.txt") && !name.includes("/custom-output/")));
});

test("A5: native tarはpayload・sort・mode・uid/gid・mtimeを固定する", async () => {
  const builder = await loadBuilder();
  const outDir = mkdtempSync(join(tmpdir(), "rinka-a5-native-"));
  builder.buildDistribution(ROOT, outDir);
  const entries = parseTarGz(join(outDir, NATIVE_NAME));
  const names = entries.map((entry) => entry.name);
  assert.deepEqual(names, [...names].sort(compareText));
  const prefix = `rinka-native-${VERSION}/`;
  for (const entry of entries) {
    assert.ok(entry.name.startsWith(prefix), `native tarのrootが不正です: ${entry.name}`);
    assert.equal(entry.uid, 0);
    assert.equal(entry.gid, 0);
    assert.equal(entry.mtime, 0);
    assert.equal(entry.type, "0", "symlink等の非regular fileを入れてはいけません");
    assert.equal(entry.data.length, entry.size);
  }
  const binary = entries.find((entry) => entry.name === `${prefix}native-host/bin/rinka-host`);
  const installer = entries.find((entry) => entry.name === `${prefix}tools/install-host.sh`);
  const manifest = entries.find((entry) => entry.name === `${prefix}extension/manifest.json`);
  const readme = entries.find((entry) => entry.name === `${prefix}README.md`);
  const readmeJa = entries.find((entry) => entry.name === `${prefix}README.ja.md`);
  assert.ok(binary && installer && manifest && readme && readmeJa, "native installerのpayloadが不足しています");
  assert.equal(binary.mode, 0o755);
  assert.equal(binary.data.subarray(0, 4).toString("latin1"), "\x7fELF", "rinka-hostはELF binaryであること");
  assert.equal(binary.data[4], 2, "64-bit ELFであること");
  assert.equal(binary.data.readUInt16LE(18), 62, "x86-64向けであること");
  assert.ok(!binary.data.includes(Buffer.from("/lib64/ld-linux")), "CGO_ENABLED=0の静的binaryであること");
  assert.ok(!names.some((name) => name.includes("native-host/src/") || name.endsWith("rinka-host.sh")), "旧TS hostを同梱しないこと");
  assert.equal(installer.mode, 0o755);
  assert.equal(manifest.mode, 0o644);
  assert.equal(manifest.data.toString("utf8"), readFileSync(join(ROOT, "extension", "manifest.json"), "utf8"));
});

test("A5: reviewable source・test runner・手動Minisign gateを文書とarchiveで固定する", async () => {
  const builder = await loadBuilder();
  const outDir = mkdtempSync(join(tmpdir(), "rinka-a5-source-"));
  builder.buildDistribution(ROOT, outDir);
  const source = readFileSync(join(outDir, SOURCE_NAME));
  const names = readCentralDirectory(source).map((record) => record.name);
  assert.deepEqual(names, [...names].sort(compareText));
  const prefix = `rinka-${VERSION}-source/`;
  for (const required of [
    "extension/manifest.json",
    "native-host/cmd/rinka-host/main.go",
    "native-host/go.mod",
    "tools/build-distribution.ts",
    "tools/build-xpi.ts",
    "test/a5-distribution-tests.ts",
    "flake.nix",
    "flake.lock",
    "README.md",
    "README.ja.md",
    "LICENSE",
  ]) {
    assert.ok(names.includes(`${prefix}${required}`), `sourceに${required}がありません`);
  }
  assert.ok(names.every((name) => name.startsWith(prefix) && !name.includes("/dist/") && !name.endsWith(".png")));
  assert.ok(zipEntry(source, `${prefix}extension/manifest.json`).equals(readFileSync(join(ROOT, "extension", "manifest.json"))));
  requireTerms(read("tools/test.sh"), [
    "(cd native-host && go test ./...)",
    "test/run-tests.ts",
    "test/feature-tests.ts",
    "test/distribution-tests.ts",
    "tools/ts-style-check.sh",
  ], "tools/test.sh");
  requireTerms(read("docs/REFERENCE.ja.md"), [
    "A5",
    "tools/build-distribution.ts",
    "SHA256SUMS",
    "SHA256SUMS.minisig",
    "Minisign",
    "53テスト",
    "鍵生成",
  ], "docs/REFERENCE.ja.md");
});
