/**
 * B3: AMO listing、reviewer notes、migration、screenshot source、source packageの一致検査。
 * distribution-tests.ts からimportする。AMO申請・Firefox観察・実Nix buildは実行しない。
 */

import { test } from "node:test";
import { compareText } from "./helpers/common.ts";
import { createDocReader, requireTerms } from "./helpers/docs.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, inflateSync } from "node:zlib";
import { readCentralDirectory } from "../tools/build-xpi.ts";
import { LEGACY_TEST_FILES } from "./helpers/legacy-test-files.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = createDocReader(ROOT);
const JA_LISTING = "store/listing.ja.md";
const EN_LISTING = "store/listing.en.md";
const REVIEWER = "store/REVIEWER_NOTES.md";
const MIGRATION_JA = "docs/MIGRATION-0.4-to-0.5.ja.md";
const MIGRATION_EN = "docs/MIGRATION-0.4-to-0.5.en.md";

const section = (text: string, name: string): string => {
  const heading = `### ${name}\n`;
  const start = text.indexOf(heading);
  if (start < 0) return "";
  const body = text.slice(start + heading.length);
  const next = body.search(/^### /m);
  return (next < 0 ? body : body.slice(0, next)).trim();
};

const decodeScreenshotPng = (data: Buffer): { width: number; height: number; colors: Set<string> } => {
  assert.equal(data.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  let offset = 8;
  let width = 0;
  let height = 0;
  let ended = false;
  const idat: Buffer[] = [];
  while (offset < data.length) {
    assert.ok(offset + 12 <= data.length, "PNG chunkが短すぎます");
    const length = data.readUInt32BE(offset);
    const type = data.subarray(offset + 4, offset + 8);
    const body = data.subarray(offset + 8, offset + 8 + length);
    const expectedCrc = data.readUInt32BE(offset + 8 + length);
    assert.equal(crc32(Buffer.concat([type, body])) >>> 0, expectedCrc, "PNG CRCが不一致です");
    if (type.toString("ascii") === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      assert.equal(body[8], 8);
      assert.equal(body[9], 6, "screenshotは `RGBA` であること");
      assert.equal(body[12], 0, "非 `interlace` であること");
    } else if (type.toString("ascii") === "IDAT") {
      idat.push(body);
    } else if (type.toString("ascii") === "IEND") {
      ended = true;
    }
    offset += length + 12;
  }
  assert.ok(ended && idat.length > 0);
  assert.equal(width, 1280);
  assert.equal(height, 800);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  assert.equal(raw.length, height * (stride + 1));
  const colors = new Set<string>();
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    assert.equal(raw[row], 0, "PNG filterは0で固定すること");
    for (let x = 0; x < width; x++) {
      const start = row + 1 + x * 4;
      colors.add(raw.subarray(start, start + 4).toString("hex"));
    }
  }
  assert.ok(colors.size >= 2, "screenshotが単色または空です");
  return { width, height, colors };
};

test("B3: JA/EN listingがmanifest・category・250字・申請前 `gate` と一致する", () => {
  const ja = read(JA_LISTING);
  const en = read(EN_LISTING);
  assert.ok(ja.length > 0, `${JA_LISTING} がありません`);
  assert.ok(en.length > 0, `${EN_LISTING} がありません`);
  const manifest = JSON.parse(read("extension/manifest.json"));
  assert.equal(manifest.name, "rinka");
  assert.equal(section(ja, "Name"), "rinka（燐火）");
  assert.equal(section(en, "Name"), "rinka");
  const listings: ReadonlyArray<readonly [string, string]> = [[JA_LISTING, ja], [EN_LISTING, en]];
  for (const [path, text] of listings) {
    assert.equal((text.match(/^- Category:/gm) ?? []).length, 1, `${path}のcategoryは1つだけであること`);
    requireTerms(text, ["- Category: `Web Development`"], path);
    const summary = section(text, "Summary");
    assert.ok(summary.length > 0 && Array.from(summary).length <= 250, `${path}の「Summary」が250字を超えます`);
    requireTerms(text, ["GitHub Issues", "Apache-2.0", "docs/PRIVACY."], path);
  }
  requireTerms(section(ja, "Summary"), ["native host", "27工具", "Linux/NixOS", "Firefox 140"], "JA Summary");
  requireTerms(section(en, "Summary"), ["native host", "27 tools", "Linux/NixOS", "Firefox 140"], "EN Summary");
  requireTerms(ja, ["native hostと手動設定が必須", "第二categoryは使わない", "空き", "未確認"], JA_LISTING);
  requireTerms(en, ["Manual native-host setup required", "only category", "availability", "unconfirmed"], EN_LISTING);
  assert.ok(!/name (?:is )?available|Add-on URL (?:is )?available/i.test(`${ja}\n${en}`), "空き確認済みと主張しないこと");
});

test("B3: listing・privacy・manifest・audit境界が同じdata flowを説明する", () => {
  const manifest = JSON.parse(read("extension/manifest.json"));
  const gecko = manifest.browser_specific_settings.gecko;
  const required = gecko.data_collection_permissions.required;
  const optional = gecko.data_collection_permissions.optional;
  assert.deepEqual(required, ["browsingActivity", "websiteContent", "websiteActivity"]);
  assert.deepEqual(optional, ["personallyIdentifyingInfo", "authenticationInfo"]);
  for (const path of [REVIEWER, "docs/PRIVACY.ja.md", "docs/PRIVACY.en.md"]) {
    const text = read(path);
    assert.ok(text.length > 0, `${path} がありません`);
    for (const category of [...required, ...optional]) {
      assert.ok(text.includes(category), `${path}に${category}がありません`);
    }
  }
  requireTerms(read(JA_LISTING), [
    "ページ本文", "スクリーンショット", "ストレージ値", "fill値", "header値",
    "URL", "履歴検索語", "selector", "wait_tab", "自機から外部へ送信",
  ], JA_LISTING);
  requireTerms(read(EN_LISTING), [
    "page text", "screenshots", "storage values", "OFF by default",
    "isTrusted:false", "do not cancel execution or roll back side effects",
  ], EN_LISTING);
  requireTerms(read(REVIEWER), [
    "page bodies", "screenshots", "storage values", "fill values", "header values",
    "URLs", "history queries", "selectors", "wait_tab", "leaves this machine",
  ], REVIEWER);
  const forbidden = ["we do not collect any data", "no data is transmitted", "ページデータは自機から出ない"];
  for (const path of [JA_LISTING, EN_LISTING, REVIEWER, "README.md", "README.ja.md"]) {
    const text = read(path).toLowerCase();
    for (const phrase of forbidden) assert.ok(!text.includes(phrase.toLowerCase()), `${path}に矛盾文言があります`);
  }
});

test("B3: reviewer notesが権限・固定関数・source build・consent・既知の限界を説明する", () => {
  const notes = read(REVIEWER);
  assert.ok(notes.length > 0, `${REVIEWER} がありません`);
  requireTerms(notes, [
    "<all_urls>", "tabs", "scripting", "history", "nativeMessaging", "storage",
    "extension/page-functions.js", "clickFunc", "fillFunc", "scrollFunc", "keyFunc", "selectsFunc", "probeFunc",
    "tablesFunc", "storageFunc", "indexedDbStorageFunc", "fetchPageFunc",
    "fixed inline", "no arbitrary", "tools/build-distribution.ts", "bash tools/test.sh",
    "Go", "Node.js 22", "SHA256SUMS", "Minisign", "Firefox 140", "Generic Linux", "Nix/NixOS",
    "OFF by default", "dryRun", "isTrusted:false", "not roll back", "AMO validator",
  ], REVIEWER);
  const manifest = JSON.parse(read("extension/manifest.json"));
  assert.deepEqual(manifest.permissions, ["tabs", "scripting", "history", "nativeMessaging", "storage"]);
  assert.deepEqual(manifest.host_permissions, ["<all_urls>"]);
  assert.ok(!manifest.permissions.includes("cookies"));
  const background = read("extension/background.js") + "\n" + read("extension/page-functions.js");
  for (const name of ["clickFunc", "fillFunc", "scrollFunc", "keyFunc", "selectsFunc", "probeFunc", "tablesFunc", "storageFunc", "indexedDbStorageFunc", "fetchPageFunc"]) {
    assert.ok(background.includes(`function ${name}`), `固定関数${name}が実装にありません`);
  }
  assert.ok(!/\beval\s*\(|new\s+Function\b/.test(background), "任意コード評価を追加しないこと");
  requireTerms(read("store/SUPPORT.md"), ["GitHub Issues"], "store/SUPPORT.md");
});

test("B3: migration・support・Apache-2.0が現行版と未実施 `gate` を正直に分ける", () => {
  const ja = read(MIGRATION_JA);
  const en = read(MIGRATION_EN);
  assert.ok(ja.length > 0, `${MIGRATION_JA} がありません`);
  assert.ok(en.length > 0, `${MIGRATION_EN} がありません`);
  requireTerms(ja, [
    "0.4.7", "0.5.0", "A6の版上げは実施済み", "未実施", "~/.config/rinka/token", "~/.config/rinka/macros.json",
    "~/.config/rinka/audit.jsonl", "0600", "tools/install-host.sh", "--check", "--uninstall",
    "Options", "既定OFF", "rollback", "Firefox観察", "実Nix", "AMO",
  ], MIGRATION_JA);
  requireTerms(en, [
    "0.4.7", "0.5.0", "A6 version bump is implemented", "unrun", "~/.config/rinka/token", "~/.config/rinka/macros.json",
    "~/.config/rinka/audit.jsonl", "0600", "tools/install-host.sh", "--check", "--uninstall",
    "Options", "OFF by default", "rollback", "Firefox observation", "real Nix", "AMO",
  ], MIGRATION_EN);
  assert.ok(!ja.includes("A6の版上げは未実施"), "JA migrationのA6状態が古い");
  assert.ok(!en.includes("A6 version bump is not implemented"), "EN migrationのA6状態が古い");
  const support = read("store/SUPPORT.md");
  requireTerms(support, [
    "https://github.com/sh-sunfaded/rinka/issues", "version", "Firefox", "OS", "error",
    "token", "page data", "do not", "best-effort",
  ], "store/SUPPORT.md");
  requireTerms(read("LICENSE"), ["Apache License", "Version 2.0"], "LICENSE");
  requireTerms(read("docs/REFERENCE.ja.md"), ["Apache-2.0", "LICENSE"], "docs/REFERENCE.ja.md");
});

test("B3: 1280x800 screenshotは `reviewable` な `SVG` `source` だけで、生成PNGをcommitしない", () => {
  const directory = join(ROOT, "store", "screenshots");
  assert.ok(existsSync(directory), "store/screenshotsがありません");
  const expected = ["01-modes.svg", "02-architecture.svg", "03-diagnostics.svg"];
  const entries = readdirSync(directory, { withFileTypes: true });
  assert.deepEqual(entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort(compareText), expected);
  for (const name of expected) {
    const svg = read(`store/screenshots/${name}`);
    requireTerms(svg, [
      'width="1280"', 'height="800"', 'viewBox="0 0 1280 800"',
      "DUMMY DATA", "NOT FIREFOX OBSERVATION",
    ], name);
    assert.ok(!/<(?:script|image|foreignObject)\b|\bhref\s*=|url\s*\(/i.test(svg), `${name}に外部参照やactive contentがあります`);
  }
  requireTerms(read(".gitignore"), ["/store/screenshots/png/"], ".gitignore");
  assert.ok(!existsSync(join(directory, "png")), "生成PNG directoryをcommit対象にしないこと");
  requireTerms(read("store/SCREENSHOTS.md"), [
    "1280x800", "SVG", "tools/build-screenshots.ts", "dummy", "Firefox観察", "AMO",
  ], "store/SCREENSHOTS.md");
});

test("B3: screenshot generatorが3枚のPNGを決定論的に生成する", async () => {
  const generator = await import("../tools/build-screenshots.ts");
  const generatorSource = read("tools/build-screenshots.ts");
  assert.ok(!generatorSource.includes("/<[^>]*>/g"), "SVG token走査に超線形正規表現を残さない");
  const legacyTestSource = LEGACY_TEST_FILES.map((name) => read(`test/${name}`)).join("\n");
  assert.ok(!legacyTestSource.includes("/^\\s*test\\(/gm"), "テスト数集計に超線形正規表現を残さない");
  assert.ok(!legacyTestSource.includes("/(\\d+)テスト/"), "README数値抽出に超線形正規表現を残さない");
  assert.throws(() => generator.buildScreenshotFiles(ROOT, ROOT), /outside the source tree/);
  assert.throws(
    () => generator.buildScreenshotFiles(ROOT, join(ROOT, "store", "screenshots", "other")),
    /outside the source tree/,
  );
  const outA = mkdtempSync(join(tmpdir(), "rinka-b3-shots-a-"));
  const outB = mkdtempSync(join(tmpdir(), "rinka-b3-shots-b-"));
  const namesA = generator.buildScreenshotFiles(ROOT, outA);
  const namesB = generator.buildScreenshotFiles(ROOT, outB);
  const expected = ["01-modes.png", "02-architecture.png", "03-diagnostics.png"];
  assert.deepEqual(namesA, expected);
  assert.deepEqual(namesB, expected);
  assert.deepEqual(readdirSync(outA).sort(compareText), expected);
  assert.deepEqual(readdirSync(outB).sort(compareText), expected);
  for (const name of expected) {
    const a = readFileSync(join(outA, name));
    const b = readFileSync(join(outB, name));
    assert.ok(a.equals(b), `${name}の再生成が非決定論的です`);
    decodeScreenshotPng(a);
  }
});

test("B3: source package・README・test runnerがB3資産と生成物除外を固定する", async () => {
  const parent = mkdtempSync(join(tmpdir(), "rinka-b3-source-"));
  const root = join(parent, "repo");
  cpSync(ROOT, root, {
    recursive: true,
    filter: (source: string): boolean => {
      const rel = relative(ROOT, source);
      if (rel === "") return true;
      if (rel === ".git" || rel.startsWith(`.git${sep}`)) return false;
      if (rel === "dist" || rel.startsWith(`dist${sep}`)) return false;
      if (/^extension\/icons\/icon-.*\.png$/.test(rel)) return false;
      if (rel === join("store", "screenshots", "png") || rel.startsWith(join("store", "screenshots", "png") + sep)) return false;
      return true;
    },
  });
  const generated = join(root, "store", "screenshots", "png");
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, "do-not-package.png"), "GENERATED-NO-SOURCE\n");
  const generatedOther = join(root, "store", "screenshots", "other");
  mkdirSync(generatedOther, { recursive: true });
  writeFileSync(join(generatedOther, "also-do-not-package.png"), "GENERATED-NO-SOURCE\n");
  const out = join(parent, "out");
  const builder = await import("../tools/build-distribution.ts");
  const result = builder.buildDistribution(root, out);
  const sourceName = result.artifacts.find((item) => item.name.endsWith("-source.zip"))?.name;
  assert.ok(sourceName, "source ZIPがありません");
  const source = readFileSync(join(out, sourceName));
  const names = readCentralDirectory(source).map((record) => record.name);
  const prefix = `rinka-${JSON.parse(read("extension/manifest.json")).version}-source/`;
  for (const required of [
    "README.md", "README.ja.md",
    JA_LISTING, EN_LISTING, REVIEWER, "store/SUPPORT.md", "store/SCREENSHOTS.md",
    "store/screenshots/01-modes.svg", "store/screenshots/02-architecture.svg",
    "store/screenshots/03-diagnostics.svg", "tools/build-screenshots.ts",
    MIGRATION_JA, MIGRATION_EN, "test/b3-distribution-tests.ts",
  ]) {
    assert.ok(names.includes(`${prefix}${required}`), `sourceに${required}がありません`);
  }
  assert.ok(names.every((name) => !name.endsWith(".png") && !name.includes("do-not-package")), "生成PNGをsource packageへ入れないこと");
  requireTerms(read("test/distribution-tests.ts"), ["./b3-distribution-tests.ts"], "test/distribution-tests.ts");
  requireTerms(read("docs/REFERENCE.ja.md"), [
    JA_LISTING, EN_LISTING, REVIEWER, "store/SUPPORT.md", "store/SCREENSHOTS.md",
    MIGRATION_JA, MIGRATION_EN, "tools/build-screenshots.ts", "tools/test.sh", "Goホスト",
  ], "docs/REFERENCE.ja.md");
  assert.equal(createHash("sha256").update(read("extension/manifest.json")).digest("hex"), "22559faeb19a5524758aeed73f73dc57f4a26ffdcebd31ca7a901643e7281271", "A6のmanifestを固定すること");
});

