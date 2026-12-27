/**
 * rinka tools/build-distribution.ts: 署名しない決定論的な配布物を組む。
 *
 * 使い方（リポジトリのルートで）:
 *   node --experimental-strip-types --no-warnings tools/build-distribution.ts [outDir]
 *
 * 出力: XPI、native host tar.gz、reviewable source ZIP、SHA256SUMS。
 * Minisignの鍵生成と SHA256SUMS.minisig の生成は行わない。署名は別承認の手動gate。
 * 依存はNode標準libraryだけ。時刻・uid/gid・出力directoryの再読込をarchiveへ入れない。
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync, gunzipSync } from "node:zlib";
import {
  buildExtensionXpi,
  buildXpi,
  canonicalCliOutputDirectory,
  canonicalOutputDirectory,
  readManifestVersion,
  validateArchivePath,
  verifyStored,
} from "./build-xpi.ts";
import type { XpiEntry } from "./build-xpi.ts";

export type DistributionArtifact = {
  name: string;
  data: Buffer;
  sha256: string;
};

export type DistributionResult = {
  version: string;
  outDir: string;
  artifacts: DistributionArtifact[];
  sourceFiles: string[];
};

type SourceFile = {
  path: string;
  data: Buffer;
  mode: number;
};

type TarInput = {
  name: string;
  data: Buffer;
  mode: number;
};

type SecretRule = {
  rule: string;
  pattern: RegExp;
};

const LOCAL_BASENAMES = new Set([
  "token",
  "audit.jsonl",
  "macros.json",
  ".env",
  "local-settings.json",
  "SHA256SUMS.minisig",
]);

const SECRET_RULES: readonly SecretRule[] = [
  {
    rule: "private-key-block",
    pattern: new RegExp(
      "-----BEGIN (?:[A-Z0-9]+ )?" +
      "PRIVATE KEY-----",
      "i",
    ),
  },
  {
    rule: "minisign-secret-key",
    pattern: new RegExp(
      "untrusted comment:[^\\r\\n]*" +
      "secret" + " key",
      "i",
    ),
  },
  {
    rule: "credential-assignment",
    pattern: /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|password|passwd|authorization|client[_-]?secret|private[_-]?key)\b\s*[:=]\s*(["'])[A-Za-z0-9_+\/\.=-]{16,}\1/i,
  },
  { rule: "bearer-token", pattern: /\bBearer\s+[A-Za-z0-9._~+\/=-]{16,}/i },
];

const compareText = (a: string, b: string): number => a === b ? 0 : a < b ? -1 : 1;
const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
const posixPath = (path: string): string => path.split(sep).join("/");

const isWithin = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const archiveMode = (path: string): number =>
  path.endsWith(".sh") || path === "native-host/bin/rinka-host" ? 0o755 : 0o644;

const isPrivateKeyFilename = (path: string): boolean => {
  const base = path.split("/").pop() ?? "";
  return /\.(?:key|pem|p12|pfx)$/i.test(base)
    || /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/i.test(base)
    || /^minisign(?:-secret)?(?:\.key)?$/i.test(base);
};

const isExcludedSource = (path: string): boolean => {
  const base = path.split("/").pop() ?? "";
  if (LOCAL_BASENAMES.has(base) || base.startsWith(".env.") || base.endsWith(".bak")) return true;
  // The compiled binary is a native payload, not reviewable source.
  if (path === "native-host/bin/rinka-host") return true;
  if (/^extension\/icons\/icon-.*\.png$/.test(path)) return true;
  if (/^store\/icons\//.test(path)) return true;
  if (/^store\/screenshots\/.*\.png$/i.test(path)) return true;
  return false;
};

const canonicalExistingDirectory = (path: string, label: string): string => {
  const resolved = resolve(path);
  const canonical = realpathSync(resolved);
  if (canonical !== resolved) {
    throw new Error(`rinka: ${label} must not contain a symlink ancestor`);
  }
  const stat = lstatSync(canonical);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`rinka: ${label} must be a real directory, not a symlink`);
  }
  return canonical;
};

const validateOutputDirectory = (rootDir: string, outDir: string): void => {
  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("rinka: source root must be a real directory, not a symlink");
  }
  if (isWithin(outDir, rootDir)) {
    throw new Error("rinka: output directory must not be the source root or its ancestor");
  }
  const outStat = lstatSync(outDir, { throwIfNoEntry: false }); // NOSONAR(tssecurity:S8707): CLI entry confines this canonical output directory to cwd.
  if (outStat === undefined) return;
  if (outStat.isSymbolicLink()) throw new Error("rinka: output directory symlink is refused");
  if (!outStat.isDirectory()) throw new Error("rinka: output path is not a directory");
};

const collectSourceFiles = (rootDir: string, outDir: string): SourceFile[] => {
  const files: SourceFile[] = [];
  const walk = (directory: string, relativeDirectory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => compareText(a.name, b.name));
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      const rel = relativeDirectory === "" ? entry.name : `${relativeDirectory}/${entry.name}`;
      const path = posixPath(rel);
      if (isWithin(outDir, absolute)) continue;
      if (path === ".git" || path.startsWith(".git/")) continue;
      if (path === ".idea" || path.startsWith(".idea/")) continue;
      if (path === "dist" || path.startsWith("dist/")) continue;
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new Error(`rinka: source symlink is refused: ${path}`);
      if (stat.isDirectory()) {
        walk(absolute, rel);
        continue;
      }
      if (!stat.isFile()) throw new Error(`rinka: non-regular source file is refused: ${path}`);
      if (isExcludedSource(path)) continue;
      if (isPrivateKeyFilename(path)) throw new Error(`rinka: private key filename is refused: ${path}`);
      validateArchivePath(path);
      files.push({ path, data: readFileSync(absolute), mode: archiveMode(path) });
    }
  };
  walk(rootDir, "");
  return files.sort((a, b) => compareText(a.path, b.path));
};

const scanOrThrow = (files: readonly { path: string; data: Buffer }[]): void => {
  for (const file of files) {
    const text = file.data.toString("utf8");
    for (const rule of SECRET_RULES) {
      if (rule.pattern.test(text)) {
        throw new Error(`rinka: secret scan failed (${rule.rule}): ${file.path}`);
      }
    }
  }
};

const writeOctal = (header: Buffer, start: number, length: number, value: number): void => {
  const text = value.toString(8);
  if (text.length > length - 1) throw new Error("rinka: tar numeric field is too large");
  header.write(`${text.padStart(length - 1, "0")}\0`, start, length, "ascii");
};

const splitTarPath = (path: string): { name: string; prefix: string } => {
  validateArchivePath(path);
  if (Buffer.byteLength(path, "utf8") <= 100) return { name: path, prefix: "" };
  const parts = path.split("/");
  for (let index = parts.length - 1; index > 0; index--) {
    const prefix = parts.slice(0, index).join("/");
    const name = parts.slice(index).join("/");
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { name, prefix };
    }
  }
  throw new Error(`rinka: tar path is too long: ${path}`);
};

const buildTarHeader = (input: TarInput): Buffer => {
  const header = Buffer.alloc(512);
  const path = splitTarPath(input.name);
  header.write(path.name, 0, 100, "utf8");
  writeOctal(header, 100, 8, input.mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, input.data.length);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  writeOctal(header, 329, 8, 0);
  writeOctal(header, 337, 8, 0);
  if (path.prefix !== "") header.write(path.prefix, 345, 155, "utf8");
  const checksum = header.reduce((sum, value) => sum + value, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
};

const buildTar = (inputs: readonly TarInput[]): Buffer => {
  const chunks: Buffer[] = [];
  const sorted = [...inputs].sort((a, b) => compareText(a.name, b.name));
  for (const input of sorted) {
    chunks.push(buildTarHeader(input), input.data);
    const padding = (512 - input.data.length % 512) % 512;
    if (padding > 0) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
};

const buildGzip = (data: Buffer): Buffer => {
  const header = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0xff]);
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(data) >>> 0, 0);
  trailer.writeUInt32LE(data.length >>> 0, 4);
  const compressed = Buffer.concat([header, deflateRawSync(data, { level: 9 }), trailer]);
  if (!gunzipSync(compressed).equals(data)) throw new Error("rinka: gzip self-check failed");
  return compressed;
};

const artifact = (name: string, data: Buffer): DistributionArtifact => ({
  name,
  data,
  sha256: sha256(data),
});

const validateOutputFiles = (outDir: string, artifacts: readonly DistributionArtifact[]): void => {
  for (const item of artifacts) {
    const path = join(outDir, item.name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined) continue;
    if (stat.isSymbolicLink()) throw new Error(`rinka: output file symlink is refused: ${item.name}`);
    if (!stat.isFile()) throw new Error(`rinka: output path is not a regular file: ${item.name}`);
  }
};

const safeExecutablePath = (candidate: string): string | null => {
  try {
    if (!isAbsolute(candidate)) return null;
    const canonical = realpathSync(candidate);
    const uid = process.getuid?.();
    if (!isAbsolute(canonical) || uid === undefined) return null;
    let current = canonical;
    while (true) {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || (stat.uid !== 0 && stat.uid !== uid)) return null;
      const inNixStore = current === "/nix/store" || current.startsWith("/nix/store/");
      if ((stat.mode & (inNixStore ? 0o222 : 0o022)) !== 0) return null;
      if (current === canonical) {
        if (!stat.isFile() || (stat.mode & 0o111) === 0) return null;
      } else if (!stat.isDirectory()) {
        return null;
      }
      const parent = dirname(current);
      if (parent === current) return canonical;
      current = parent;
    }
  } catch {
    return null;
  }
};

const resolveBash = (): string => {
  const candidates = ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"];
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (isAbsolute(directory)) candidates.push(join(directory, "bash"));
  }
  for (const candidate of candidates) {
    const safe = safeExecutablePath(candidate);
    if (safe !== null) return safe;
  }
  throw new Error("rinka: safe bash executable was not found");
};

const buildNativeHost = (rootDir: string): void => {
  if (existsSync(join(rootDir, "native-host", "bin", "rinka-host"))) return;
  const bashPath = resolveBash();
  if (!isAbsolute(bashPath)) throw new Error("rinka: bash path must be absolute");
  const result = spawnSync(bashPath, [join(rootDir, "tools", "build-host.sh")], {
    cwd: rootDir,
    stdio: "inherit",
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error("rinka: Go native host build failed");
  }
};

export const buildDistribution = (rootDirectory: string, outputDirectory: string): DistributionResult => {
  const rootDir = canonicalExistingDirectory(rootDirectory, "source root");
  const outDir = canonicalOutputDirectory(outputDirectory);
  validateOutputDirectory(rootDir, outDir);
  const signatureStat = lstatSync(join(outDir, "SHA256SUMS.minisig"), { throwIfNoEntry: false }); // NOSONAR(tssecurity:S8707): CLI entry confines this canonical output directory to cwd.
  if (signatureStat !== undefined) {
    throw new Error("rinka: existing SHA256SUMS.minisig is preserved; manual signing is a separate gate");
  }
  const version = readManifestVersion(rootDir);
  buildNativeHost(rootDir);
  const sourceFiles = collectSourceFiles(rootDir, outDir);
  scanOrThrow(sourceFiles);
  const staging = mkdtempSync(join(tmpdir(), "rinka-distribution-"));
  try {
    const xpiPath = buildExtensionXpi(rootDir, staging);
    const xpiName = basename(xpiPath);
    if (xpiName !== `rinka-${version}.xpi`) throw new Error("rinka: XPI filename does not match manifest.version");
    const xpi = artifact(xpiName, readFileSync(xpiPath));

    const nativePrefix = `rinka-native-${version}`;
    const nativeFiles = sourceFiles.filter((file) =>
      file.path.startsWith("native-host/")
      || file.path === "extension/manifest.json"
      || file.path === "tools/install-host.sh"
      || file.path === "README.md"
      || file.path === "README.ja.md"
      || file.path === "LICENSE"
    );
    const nativeInputs: TarInput[] = nativeFiles.map((file) => ({
      name: `${nativePrefix}/${file.path}`,
      data: file.data,
      mode: file.mode,
    }));
    const hostBinaryPath = join(rootDir, "native-host", "bin", "rinka-host");
    const hostBinaryStat = lstatSync(hostBinaryPath);
    if (hostBinaryStat.isSymbolicLink() || !hostBinaryStat.isFile()) {
      throw new Error("rinka: native host binary must be a regular file");
    }
    nativeInputs.push({
      name: `${nativePrefix}/native-host/bin/rinka-host`,
      data: readFileSync(hostBinaryPath),
      mode: 0o755,
    });
    for (const required of ["native-host/install/rinka-host.sh", "tools/install-host.sh", "extension/manifest.json"]) {
      if (!nativeFiles.some((file) => file.path === required)) {
        throw new Error(`rinka: native payload is missing ${required}`);
      }
    }
    const nativeTar = buildTar(nativeInputs);
    const native = artifact(`${nativePrefix}.tar.gz`, buildGzip(nativeTar));

    const sourcePrefix = `rinka-${version}-source`;
    const sourceEntries: XpiEntry[] = sourceFiles.map((file) => ({
      name: `${sourcePrefix}/${file.path}`,
      data: file.data,
    }));
    const sourceZip = buildXpi(sourceEntries);
    verifyStored(sourceZip, sourceEntries);
    const source = artifact(`${sourcePrefix}.zip`, sourceZip);

    const payloads = [native, source, xpi].sort((a, b) => compareText(a.name, b.name));
    scanOrThrow(payloads.map((item) => ({ path: item.name, data: item.data })));
    const checksumData = Buffer.from(
      payloads.map((item) => `${item.sha256}  ${item.name}\n`).join(""),
      "utf8",
    );
    const artifacts = [...payloads, artifact("SHA256SUMS", checksumData)];
    for (const item of artifacts) validateArchivePath(item.name);

    validateOutputFiles(outDir, artifacts);
    mkdirSync(outDir, { recursive: true });
    for (const item of artifacts) writeFileSync(join(outDir, item.name), item.data);
    return {
      version,
      outDir,
      artifacts,
      sourceFiles: sourceFiles.map((file) => file.path),
    };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
};

const invokedDirectly = process.argv[1] === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
    const requestedOutDir = process.argv[2];
    const outDir = requestedOutDir === undefined ? join(rootDir, "dist") : canonicalCliOutputDirectory(requestedOutDir);
    const result = buildDistribution(rootDir, outDir);
    for (const item of result.artifacts) {
      console.log(`${item.sha256}  ${join(result.outDir, item.name)}`);
    }
    console.log("rinka: unsigned distribution. No keys were generated. SHA256SUMS.minisig remains a separate manual Minisign gate.");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
