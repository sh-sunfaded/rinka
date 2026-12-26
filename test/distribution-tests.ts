/**
 * rinka test/distribution-tests.ts: 配布・privacy文書と実装の一致検査。
 * A2: Generic Linux installer。A3: Nix package。A4: 汎用HTTPS診断。A5: 再現可能な配布物。B0: data inventory。B1: Firefox 140 consent・PNG icons。B2: options・capability強制。B3: AMO assets。C6/C7/C8/C9: 保存macroとMCP管理・名前実行・応答上限文書。
 * 既存 suite とは独立に実行する。
 *
 * 実行: node --experimental-strip-types --no-warnings test/distribution-tests.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, inflateSync } from "node:zlib";
import { createHash } from "node:crypto";
import { findExecutable, fixedBash, fixedPath, fixedTestEnvironment, safeTestPath } from "./helpers/common.ts";
import { buildExtensionXpi, readCentralDirectory } from "../tools/build-xpi.ts";
import { createNativeReader } from "../native-host/src/native.ts";
import "./a4-diagnostics-tests.ts";
import "./a5-distribution-tests.ts";
import "./b3-distribution-tests.ts";
import "./a6-distribution-tests.ts";
import "./release-gate-tests.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const read = (relative: string): string => {
  const path = join(ROOT, relative);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const expectRecord = (value: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(`テスト内部エラー: ${what}がrecordではありません`);
  return value;
};

const requireTerms = (text: string, terms: readonly string[], what: string): void => {
  for (const term of terms) {
    assert.ok(text.includes(term), `${what}に「${term}」の説明がありません`);
  }
};

const JA = "docs/PRIVACY.ja.md";
const EN = "docs/PRIVACY.en.md";

test("B0: JA/EN privacy文書が存在し、現行と予定を分けている", () => {
  const ja = read(JA);
  const en = read(EN);
  assert.ok(ja.length > 0, `${JA} がありません`);
  assert.ok(en.length > 0, `${EN} がありません`);
  requireTerms(ja, ["データ棚卸し", "現在の実装", "予定", "未実装"], JA);
  requireTerms(en, ["Data inventory", "Current implementation", "Planned", "not implemented"], EN);
});

test("B0: 収集・処理するデータの棚卸しがJA/ENにそろっている", () => {
  requireTerms(read(JA), [
    "browsingActivity", "websiteContent", "URL", "履歴", "スクリーンショット",
    "localStorage", "sessionStorage", "cookie", "IndexedDB", "fetch", "ヘッダー",
    "保存マクロ", "ローカルファイル",
  ], JA);
  requireTerms(read(EN), [
    "browsingActivity", "websiteContent", "URL", "history", "screenshots",
    "localStorage", "sessionStorage", "cookies", "IndexedDB", "fetch", "headers",
    "saved macros", "local files",
  ], EN);
});

test("B0: Vibe Work・Funnel・汎用proxy・cron_relayの流れを説明する", () => {
  requireTerms(read(JA), [
    "Vibe Work", "Tailscale Funnel", "汎用HTTPS proxy", "cron_relay",
    "127.0.0.1:8765/mcp", "自機から外部へ送信",
  ], JA);
  requireTerms(read(EN), [
    "Vibe Work", "Tailscale Funnel", "generic HTTPS proxy", "cron_relay",
    "127.0.0.1:8765/mcp", "leaves this machine",
  ], EN);
});

test("B0: 保存場所・権限・rotation・削除方法をJA/ENへ明記する", () => {
  for (const [path, extra] of [[JA, "監査"], [EN, "audit"]]) {
    requireTerms(read(path), [
      "~/.config/rinka/token", "~/.config/rinka/audit.jsonl", "64KB", "0600",
      "~/.config/rinka/macros.json", extra,
    ], path);
  }
  requireTerms(read(JA), ["削除"], JA);
  requireTerms(read(EN), ["delete"], EN);
});

test("C6: 保存macroのlocal plaintext・mask・削除をJA/ENとREADMEへ明記する", () => {
  requireTerms(read(JA), [
    "C6", "macro add", "macro list", "macro show", "macro delete", "--reveal",
    "ローカルplaintext", "fill値", "header値", "MCP",
  ], JA);
  requireTerms(read(EN), [
    "C6", "macro add", "macro list", "macro show", "macro delete", "--reveal",
    "local plaintext", "fill values", "header values", "MCP",
  ], EN);
  requireTerms(read("docs/REFERENCE.ja.md"), ["macro add", "macro list", "macro show", "macro delete", "--reveal", "0600"], "docs/REFERENCE.ja.md");
  assert.ok(!read(JA).includes("現在このファイルは作らない"), "C6の保存fileを未作成と説明しない");
  assert.ok(!read(EN).includes("This file is not created currently"), "C6の保存fileを未作成と説明しない");
});

test("C7: MCP macro管理・local administration guard・mask・データの流れをJA/ENとREADMEへ明記する", () => {
  requireTerms(read(JA), [
    "C7", "macro_add", "macro_list", "macro_show", "macro_delete", "RINKA_MACRO_ADMIN",
    "WRITE状態", "常に", "mask", "接続済みclientからnative hostへ", "名前reference", "未実装",
  ], JA);
  requireTerms(read(EN), [
    "C7", "macro_add", "macro_list", "macro_show", "macro_delete", "RINKA_MACRO_ADMIN",
    "WRITE state", "always", "mask", "connected client to the native host", "named reference", "not implemented",
  ], EN);
  requireTerms(read("docs/REFERENCE.ja.md"), [
    "27本", "読み取り13", "書き込み13", "macro_add", "macro_list", "macro_show", "macro_delete",
    "RINKA_MACRO_ADMIN", "対象ガード", "適用外", "常に", "mask",
  ], "docs/REFERENCE.ja.md");
  requireTerms(read("native-host/install/rinka-host.sh"), ["27本", "-ne 27"], "rinka-host.sh");
  requireTerms(read("tools/field-test.sh"), ["tools/list(27)", "27ツール"], "field-test.sh");
  assert.ok(!read(JA).includes("MCPのmacro管理工具と名前reference実行は未実装"), "C7管理工具を未実装のまま説明しない");
  assert.ok(!read(EN).includes("MCP management and named execution for saved macros (C7/C8)"), "C7/C8をまとめて未実装と説明しない");
});

test("C8: 保存名run_macro・dryRun・全静的検査・原文実行とmask/監査境界をJA/ENとREADMEへ明記する", () => {
  requireTerms(read(JA), [
    "C8", "run_macro", "macro", "dryRun", "parseMacro", "保存原文", "macro_show", "mask",
    "保存名", "監査",
  ], JA);
  requireTerms(read(EN), [
    "C8", "run_macro", "macro", "dryRun", "parseMacro", "original saved values", "macro_show", "mask",
    "saved name", "audit",
  ], EN);
  requireTerms(read("docs/REFERENCE.ja.md"), [
    "C8", "run_macro", "macro", "dryRun:true", "parseMacro", "保存原文", "macro_show", "mask",
    "保存名",
  ], "docs/REFERENCE.ja.md");
  assert.ok(!read(JA).includes("`run_macro`の名前referenceと保存 `macro` 実行は未実装"), "C8を未実装のまま説明しない");
  assert.ok(!read(EN).includes("Named `run_macro` references and saved macro execution remain unimplemented"), "C8を未実装のまま説明しない");
  assert.ok(!read(JA).includes("**保存 `macro` の名前reference実行（C8）**"), "実装済みC8を予定節へ残さない");
  assert.ok(!read(EN).includes("**Named reference execution for saved macros (C8)**"), "実装済みC8を予定節へ残さない");
});

test("C9: run_macro応答上限・集約後truncation・副作用非巻き戻しをJA/ENとREADMEへ明記する", () => {
  requireTerms(read(JA), [
    "C9", "maxResponseBytes", "RINKA_MACRO_MAX_RESPONSE_BYTES", "67108864",
    "truncated", "completedSteps", "omittedSteps", "totalSteps", "tabsOmitted",
    "集約後", "副作用", "巻き戻", "MCP envelope", "受付監査",
  ], JA);
  requireTerms(read(EN), [
    "C9", "maxResponseBytes", "RINKA_MACRO_MAX_RESPONSE_BYTES", "67108864",
    "truncated", "completedSteps", "omittedSteps", "totalSteps", "tabsOmitted",
    "post-aggregation", "side effects", "not rolled back", "MCP envelope", "acceptance audit",
  ], EN);
  requireTerms(read("docs/REFERENCE.ja.md"), [
    "C9", "maxResponseBytes", "RINKA_MACRO_MAX_RESPONSE_BYTES", "67108864",
    "truncated", "tabsOmitted", "集約後", "副作用",
  ], "docs/REFERENCE.ja.md");
  assert.ok(!read(JA).includes("`maxResponseBytes`と`RINKA_MACRO_MAX_RESPONSE_BYTES`は未実装"), "C9を未実装のまま説明しない");
  assert.ok(!read(EN).includes("`maxResponseBytes` and `RINKA_MACRO_MAX_RESPONSE_BYTES` are not implemented"), "C9を未実装のまま説明しない");
  assert.ok(!read(JA).includes("**`run_macro` 応答上限（C9）**"), "実装済みC9を予定節へ残さない");
  assert.ok(!read(EN).includes("**`run_macro` response cap (C9)**"), "実装済みC9を予定節へ残さない");
});

test("C11: Unicode code-point paging・byte defense・監査とMCP envelopeの境界をJA/ENとREADMEへ明記する", () => {
  requireTerms(read(JA), [
    "C11", "RINKA_SLICE_CHARS", "100000", "1000000", "offset", "limit",
    "Unicode", "code point", "truncated", "nextOffset", "RINKA_READ_MAX_BYTES",
    "MCP envelope", "受付監査", "副作用",
  ], JA);
  requireTerms(read(EN), [
    "C11", "RINKA_SLICE_CHARS", "100000", "1000000", "offset", "limit",
    "Unicode", "code point", "truncated", "nextOffset", "RINKA_READ_MAX_BYTES",
    "MCP envelope", "acceptance audit", "side effects",
  ], EN);
  requireTerms(read("docs/REFERENCE.ja.md"), [
    "C11", "RINKA_SLICE_CHARS", "100000", "1000000", "offset", "limit",
    "Unicode", "truncated", "nextOffset", "RINKA_READ_MAX_BYTES", "副作用", "85テスト", "31テスト",
  ], "docs/REFERENCE.ja.md");
  assert.ok(!read(JA).includes("`offset`と`limit`は未実装"), "C11を未実装のまま説明しない");
  assert.ok(!read(EN).includes("`offset` and `limit` are not implemented"), "C11を未実装のまま説明しない");
});

test("B0: storage・cookie・IndexedDB・fetch headerの境界を固定する", () => {
  requireTerms(read(JA), [
    "指定キー", "document.cookie", "HttpOnly", "cookies API", "指定したDB",
    "新規作成", "Authorization", "名前とバイト長",
  ], JA);
  requireTerms(read(EN), [
    "specified key", "document.cookie", "HttpOnly", "cookies API", "specified database",
    "create", "Authorization", "names and byte lengths",
  ], EN);
  requireTerms(read(JA), ["fetch_page", "ページ本人", "同一origin", "authenticationInfo", 'redirect: "error"'], JA);
  requireTerms(read(EN), ["fetch_page", "page principal", "same-origin", "authenticationInfo", 'redirect: "error"'], EN);
});

test("B0/B1: manifestのdata collection申告と文書が一致する", () => {
  const manifest = expectRecord(JSON.parse(read("extension/manifest.json")), "manifest");
  const settings = expectRecord(manifest.browser_specific_settings, "browser_specific_settings");
  const gecko = expectRecord(settings.gecko, "gecko");
  const collection = expectRecord(gecko.data_collection_permissions, "data_collection_permissions");
  const required = collection.required;
  const optional = collection.optional;
  assert.ok(Array.isArray(required), "data collection required が配列ではありません");
  assert.ok(Array.isArray(optional), "data collection optional が配列ではありません");
  assert.deepEqual(required, ["browsingActivity", "websiteContent", "websiteActivity"]);
  assert.deepEqual(optional, ["personallyIdentifyingInfo", "authenticationInfo"]);
  for (const path of [JA, EN]) {
    const text = read(path);
    for (const category of [...required, ...optional]) {
      assert.ok(text.includes(category), `${path}に${category}がありません`);
    }
    assert.ok(text.includes("B2"), `${path}にB2のoptional同意強制の説明がありません`);
  }
});

test("B0: ページデータが外部へ出ないという矛盾した断定を配布文書に残さない", () => {
  const targets = ["README.md", "README.ja.md", JA, EN];
  const forbidden = [
    "ページデータは自機から出ない",
    "データを一切収集しない",
    "外部へは一切送信しない",
    "page data never leaves",
    "we do not collect any data",
    "no data is transmitted",
  ];
  for (const path of targets) {
    const text = read(path).toLowerCase();
    for (const phrase of forbidden) {
      assert.ok(!text.includes(phrase.toLowerCase()), `${path}に矛盾文言「${phrase}」があります`);
    }
  }
  for (const path of ["README.md", "README.ja.md"]) {
    assert.ok(read(path).includes("docs/PRIVACY.ja.md"), `${path}からJA privacy文書へリンクしていません`);
    assert.ok(read(path).includes("docs/PRIVACY.en.md"), `${path}からEN privacy文書へリンクしていません`);
  }
});

const PNG_SIZES: readonly number[] = [16, 32, 48, 64, 96, 128];

const decodeRgbaPng = (data: Buffer, expectedSize: number): { width: number; height: number; pixels: Buffer } => {
  assert.equal(data.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG signatureがありません");
  let pos = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  let ended = false;
  while (pos < data.length) {
    assert.ok(pos + 12 <= data.length, "PNG chunkが短すぎます");
    const length = data.readUInt32BE(pos);
    const type = data.subarray(pos + 4, pos + 8);
    const body = data.subarray(pos + 8, pos + 8 + length);
    const expectedCrc = data.readUInt32BE(pos + 8 + length);
    assert.equal(crc32(Buffer.concat([type, body])) >>> 0, expectedCrc, `PNG ${type.toString()} のCRCが不一致です`);
    if (type.toString("ascii") === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      assert.equal(body[8], 8, "PNGは8bitであること");
      assert.equal(body[9], 6, "PNGはRGBAであること");
      assert.equal(body[10], 0);
      assert.equal(body[11], 0);
      assert.equal(body[12], 0, "PNGは非interlaceであること");
    } else if (type.toString("ascii") === "IDAT") {
      idat.push(body);
    } else if (type.toString("ascii") === "IEND") {
      ended = true;
    }
    pos += 12 + length;
  }
  assert.ok(ended, "PNGにIENDがありません");
  assert.equal(width, expectedSize);
  assert.equal(height, expectedSize);
  assert.ok(idat.length > 0, "PNGにIDATがありません");
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  assert.equal(raw.length, height * (stride + 1), "PNGの展開後サイズが不一致です");
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    assert.equal(raw[row], 0, "生成PNGのfilterは0で固定すること");
    raw.copy(pixels, y * stride, row + 1, row + 1 + stride);
  }
  return { width, height, pixels };
};

const xpiEntry = (xpi: Buffer, name: string): Buffer => {
  const record = readCentralDirectory(xpi).find((candidate) => candidate.name === name);
  assert.ok(record, `XPIに${name}がありません`);
  const lfh = record.offset;
  assert.equal(xpi.readUInt32LE(lfh), 0x04034b50);
  const dataStart = lfh + 30 + xpi.readUInt16LE(lfh + 26) + xpi.readUInt16LE(lfh + 28);
  return xpi.subarray(dataStart, dataStart + record.size);
};

test("B1: Firefox 140・data collection taxonomy・technicalAndInteraction非申告を固定する", () => {
  const manifest = expectRecord(JSON.parse(read("extension/manifest.json")), "manifest");
  const settings = expectRecord(manifest.browser_specific_settings, "browser_specific_settings");
  const gecko = expectRecord(settings.gecko, "gecko");
  assert.equal(gecko.strict_min_version, "140.0");
  const collection = expectRecord(gecko.data_collection_permissions, "data_collection_permissions");
  assert.deepEqual(collection.required, ["browsingActivity", "websiteContent", "websiteActivity"]);
  assert.deepEqual(collection.optional, ["personallyIdentifyingInfo", "authenticationInfo"]);
  assert.ok(!JSON.stringify(collection).includes("technicalAndInteraction"));
  for (const path of [JA, EN, "docs/REFERENCE.en.md", "docs/REFERENCE.ja.md"]) {
    const text = read(path);
    requireTerms(text, ["websiteActivity", "personallyIdentifyingInfo", "authenticationInfo", "B2"], path);
    assert.ok(!text.includes("technicalAndInteraction"), `${path}がtechnicalAndInteractionを申告しています`);
  }
});

test("B2/C3/C4/C5: options_uiがuser gestureの同意toggleとarea別storage同意を配布する", () => {
  const manifest = expectRecord(JSON.parse(read("extension/manifest.json")), "manifest");
  const options = expectRecord(manifest.options_ui, "options_ui");
  assert.equal(options.page, "options.html");
  assert.equal(options.open_in_tab, true);
  const permissions = manifest.permissions;
  assert.ok(Array.isArray(permissions), "permissionsは配列であること");
  assert.ok(permissions.includes("storage"), "storage area consentにはstorage permissionが必要");
  assert.ok(!permissions.includes("cookies"), "C3でcookies permissionを追加しないこと");
  const html = read("extension/options.html");
  requireTerms(html, [
    "browsingActivity", "websiteContent", "websiteActivity", "personallyIdentifyingInfo", "authenticationInfo",
    "localStorage", "sessionStorage", "document.cookie", "IndexedDB", "rinkaStorageArea.local", "rinkaStorageArea.session", "rinkaStorageArea.cookie", "rinkaStorageArea.indexeddb",
    "既定OFF", "PRIVACY.ja.md", "PRIVACY.en.md", 'src="capabilities.js"', 'src="options.js"',
  ], "options.html");
  assert.ok(!/<script\b[^>]*>/i.test(html.replace(/<script\s+src="(?:capabilities|options)\.js"><\/script>/g, "")), "inline scriptを入れないこと");
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 6);
  assert.ok(!/type="checkbox"[^>]*checked/i.test(html), "checkboxのHTML既定をONにしないこと");
  const script = read("extension/options.js");
  requireTerms(script, ["addEventListener(\"change\"", "rinkaCapabilities.set", "rinkaCapabilities.setStorageArea", "browser.permissions", "browser.storage", "capabilities/refresh"], "options.js");
  assert.ok(!script.includes("innerHTML"), "options.jsへinnerHTMLを使わないこと");
  const addonCapabilities = read("extension/capabilities.js");
  requireTerms(addonCapabilities, ["permissionsApi.request", "permissionsApi.remove", "permissionsApi.getAll", "readStorageAreas", "requireStorageArea", "setStorageArea"], "capabilities.js");
  requireTerms(read("docs/REFERENCE.ja.md"), ["fetch_page", "27本", "C2", "C3", "C4", "C5", "sessionStorage", "document.cookie", "IndexedDB"], "docs/REFERENCE.ja.md");
  requireTerms(read("extension/options.html"), ["fetch_page", "同一origin"], "options.html");
  requireTerms(addonCapabilities, ["fetch_page"], "capabilities.js");
  requireTerms(read("native-host/src/capabilities.ts"), ["fetch_page", "localStorage", "sessionStorage", "document.cookie", "IndexedDB"], "native-host/src/capabilities.ts");
});

test("B1: PNGはsourceにcommitせず、XPI生成時のCRC・decode・非空pixelを検査する", async () => {
  requireTerms(read(".gitignore"), ["/extension/icons/icon-*.png", "/store/icons/"], ".gitignore");
  const manifest = expectRecord(JSON.parse(read("extension/manifest.json")), "manifest");
  const icons = expectRecord(manifest.icons, "icons");
  const action = expectRecord(manifest.action, "action");
  const actionIcons = expectRecord(action.default_icon, "action.default_icon");
  const generator = await import("../tools/build-icons.ts") as {
    renderIcon: (svg: string, size: number) => Buffer;
  };
  const svg = read("extension/icons/icon.svg");
  const out = mkdtempSync(join(tmpdir(), "rinka-b1-png-"));
  const xpi = readFileSync(buildExtensionXpi(ROOT, out));
  for (const size of PNG_SIZES) {
    const sourcePath = `extension/icons/icon-${size}.png`;
    const entryName = `icons/icon-${size}.png`;
    assert.equal(icons[String(size)], entryName);
    assert.ok(!existsSync(join(ROOT, sourcePath)), `${sourcePath}をcommit対象にしないこと`);
    const packed = xpiEntry(xpi, entryName);
    assert.ok(packed.equals(generator.renderIcon(svg, size)), `${entryName}がSVGからの再生成と一致しません`);
    const decoded = decodeRgbaPng(packed, size);
    const colors = new Set<string>();
    for (let i = 0; i < decoded.pixels.length; i += 4) {
      colors.add(decoded.pixels.subarray(i, i + 4).toString("hex"));
    }
    assert.ok(colors.size >= 4, `${entryName}が単色または空です`);
    assert.equal(decoded.pixels[3], 0, `${entryName}の角は透明であること`);
    const center = (Math.floor(size / 2) * size + Math.floor(size / 2)) * 4;
    assert.equal(decoded.pixels[center + 3], 255, `${entryName}の中心は不透明であること`);
  }
  assert.equal(actionIcons["32"], "icons/icon-32.png");
  assert.equal(actionIcons["64"], "icons/icon-64.png");
  for (const size of [32, 64]) {
    assert.ok(!existsSync(join(ROOT, "store", "icons", `icon-${size}.png`)), "store PNGもcommit対象にしないこと");
  }
});

test("B1: 純Nodeのicon generatorが一時directoryへ決定論的に生成する", async () => {
  const generator = await import("../tools/build-icons.ts") as {
    buildIconFiles: (rootDir: string) => string[];
  };
  const svg = read("extension/icons/icon.svg");
  const generate = (root: string): string[] => {
    mkdirSync(join(root, "extension", "icons"), { recursive: true });
    writeFileSync(join(root, "extension", "icons", "icon.svg"), svg);
    return generator.buildIconFiles(root);
  };
  const rootA = mkdtempSync(join(tmpdir(), "rinka-icons-a-"));
  const rootB = mkdtempSync(join(tmpdir(), "rinka-icons-b-"));
  const namesA = generate(rootA);
  const namesB = generate(rootB);
  assert.deepEqual(namesA, namesB);
  assert.equal(namesA.length, 8);
  for (const relative of namesA) {
    assert.ok(readFileSync(join(rootA, relative)).equals(readFileSync(join(rootB, relative))), `${relative}の再生成が非決定論的です`);
  }
  for (const size of [32, 64]) {
    const extension = readFileSync(join(rootA, "extension", "icons", `icon-${size}.png`));
    const store = readFileSync(join(rootA, "store", "icons", `icon-${size}.png`));
    decodeRgbaPng(store, size);
    assert.ok(store.equals(extension), `store icon ${size} がextensionと不一致です`);
  }
});

test("B1/B2: XPIへoptions・capabilitiesとmanifest PNGを含め、2回buildがbyte一致する", () => {
  const outA = mkdtempSync(join(tmpdir(), "rinka-b1-a-"));
  const outB = mkdtempSync(join(tmpdir(), "rinka-b1-b-"));
  const pathA = buildExtensionXpi(ROOT, outA);
  const pathB = buildExtensionXpi(ROOT, outB);
  const xpiA = readFileSync(pathA);
  const xpiB = readFileSync(pathB);
  assert.ok(xpiA.equals(xpiB), "XPIの2回buildが非決定論的です");
  const names = readCentralDirectory(xpiA).map((record) => record.name);
  assert.deepEqual(names, [
    "manifest.json", "options.html", "options.css", "capabilities.js", "options.js",
    "guards.js", "errors.js", "page-functions.js", "background.js", "icons/icon.svg",
    ...PNG_SIZES.map((size) => `icons/icon-${size}.png`),
  ]);
});

test("C4: cookieはdocument.cookieだけで、C3のmanifestとFirefox観察手順を固定する", () => {
  const manifest = read("extension/manifest.json");
  assert.equal(createHash("sha256").update(manifest).digest("hex"), "22559faeb19a5524758aeed73f73dc57f4a26ffdcebd31ca7a901643e7281271", "C4 manifest permissions remain fixed at A6");
  const background = read("extension/background.js") + "\n" + read("extension/page-functions.js");
  requireTerms(background, ["document.cookie", "storageFunc", "cookie"], "background.js");
  assert.ok(!background.includes("browser.cookies") && !background.includes("cookies.getAll") && !background.includes("cookies.get("), "cookies APIを使わないこと");
  const field = read("tools/field-test-c4.sh");
  requireTerms(field, ["C4", "cookie", "Firefox観察", "rinka-ft-cookie"], "tools/field-test-c4.sh");
  requireTerms(read("tools/field-test.sh"), ["field-test-c4.sh"], "tools/field-test.sh");
  requireTerms(read("test/fixtures/storage.html"), ["<!DOCTYPE html>", "document.cookie", "rinka-ft-cookie"], "storage.html");
  requireTerms(read(JA), ["C4", "document.cookie", "HttpOnly", "重複"], JA);
  requireTerms(read(EN), ["C4", "document.cookie", "HttpOnly", "duplicate"], EN);
  const forbidden = "実" + "機";
  for (const path of ["tools/field-test-c4.sh", "test/c4-feature-tests.ts", "test/fixtures/storage.html"]) {
    assert.ok(!read(path).includes(forbidden), `${path}にはFirefox観察または実ブラウザと書くこと`);
  }
});

test("C5: IndexedDBは独立同意・直接openCursorだけで、C4のmanifestとresponse shapeを固定する", () => {
  const manifest = read("extension/manifest.json");
  assert.equal(createHash("sha256").update(manifest).digest("hex"), "22559faeb19a5524758aeed73f73dc57f4a26ffdcebd31ca7a901643e7281271", "C5 manifest permissions remain fixed at A6");
  const background = read("extension/background.js") + "\n" + read("extension/page-functions.js");
  requireTerms(background, ["indexedDbStorageFunc", "indexedDB.databases()", "openCursor", "indexeddb"], "background.js");
  assert.ok(!background.includes("browser.cookies") && !background.includes("cookies.getAll") && !background.includes("cookies.get("), "cookies APIを使わないこと");
  const field = read("tools/field-test-c5.sh");
  requireTerms(field, ["C5", "indexeddb", "IndexedDB", "Firefox観察", "rinka-ft-object-idb", "check-idb"], "tools/field-test-c5.sh");
  requireTerms(read("tools/field-test.sh"), ["field-test-c5.sh"], "tools/field-test.sh");
  requireTerms(read("test/fixtures/storage.html"), ["indexedDB", "rinka-ft-empty-idb", "rinka-ft-object-idb", "check-idb", "deleteDatabase"], "storage.html");
  requireTerms(read(JA), ["C5", "IndexedDB", "readonly", "openCursor", "存在しないストア"], JA);
  requireTerms(read(EN), ["C5", "IndexedDB", "readonly", "openCursor", "missing store"], EN);
  requireTerms(read("test/c5-feature-tests.ts"), ["C5", "indexeddb", "openCursor", "database", "store"], "c5-feature-tests.ts");
  const forbidden = "実" + "機";
  for (const path of ["tools/field-test-c5.sh", "test/c5-feature-tests.ts", "test/fixtures/storage.html"]) {
    assert.ok(!read(path).includes(forbidden), `${path}にはFirefox観察または実ブラウザと書くこと`);
  }
  const fieldSource = read("tools/field-test-c5.sh");
  assert.ok(!fieldSource.includes('structuredContent.area') && !fieldSource.includes('structuredContent.database') && !fieldSource.includes('structuredContent.store'), "MCP response must keep the existing five-field shape");
});

test("C10: select集約・操作後navigation・fail-closedなexpectをJA/ENとREADMEへ明記する", () => {
  requireTerms(read(JA), [
    "C10", "selectedValues", "selectedTexts", "optionCount", "selectionTruncated",
    "tabAfter", "navigation", "pending", "committed", "unknown", "wait_tab", "受付監査",
  ], JA);
  requireTerms(read(EN), [
    "C10", "selectedValues", "selectedTexts", "optionCount", "selectionTruncated",
    "tabAfter", "navigation", "pending", "committed", "unknown", "wait_tab", "acceptance audit",
  ], EN);
  requireTerms(read("docs/REFERENCE.ja.md"), [
    "C10", "selectedValues", "selectedTexts", "optionCount", "selectionTruncated",
    "tabAfter", "navigation", "pending", "committed", "unknown", "wait_tab", "85テスト", "31テスト",
  ], "docs/REFERENCE.ja.md");
  requireTerms(read("test/c10-feature-tests.ts"), [
    "C10", "selectedValues", "selectedTexts", "selectionTruncated", "pending", "committed", "unknown",
  ], "test/c10-feature-tests.ts");
  const manifest = read("extension/manifest.json");
  assert.equal(createHash("sha256").update(manifest).digest("hex"), "22559faeb19a5524758aeed73f73dc57f4a26ffdcebd31ca7a901643e7281271", "C10 must not add a manifest permission");
  const forbidden = "実" + "機";
  assert.ok(!read("test/c10-feature-tests.ts").includes(forbidden), "C10 test uses Firefox観察 or 実ブラウザ terminology");
});

test("A2: Generic Linux installerの往復・PATH独立・RINKA_LAUNCHERと文書を固定する", () => {
  const home = mkdtempSync(join(tmpdir(), "rinka-a2-test-home-"));
  const result = spawnSync(fixedBash(), [join(ROOT, "tools/test-installer.sh")], {
    env: fixedTestEnvironment(home), encoding: "utf8", timeout: 120000,
  });
  assert.equal(result.status, 0, `A2 installer testが失敗しました: ${String(result.error ?? "")}\n${result.stdout}\n${result.stderr}`);
  requireTerms(result.stdout, ["OK: A2 installer"], "tools/test-installer.sh");
  requireTerms(read("tools/install-host.sh"), [
    "RINKA_LAUNCHER", "--check", "--uninstall", ".local/lib/rinka", ".local/bin/rinka-host",
    ".mozilla/native-messaging-hosts", "0600",
  ], "tools/install-host.sh");
  requireTerms(read("docs/REFERENCE.ja.md"), [
    "A2", "~/.local/lib/rinka/", "~/.local/bin/rinka-host",
    "~/.mozilla/native-messaging-hosts/rinka.json", "RINKA_LAUNCHER", "--check", "--uninstall",
    "0600", "sudo", "repo直実行", "install済み", "tools/test-installer.sh", "31テスト",
  ], "docs/REFERENCE.ja.md");
});

const pathWithOnly = (names: readonly string[]): string => {
  const directory = mkdtempSync(join(tmpdir(), "rinka-a3-path-"));
  for (const name of names) {
    symlinkSync(findExecutable(name), join(directory, name));
  }
  return safeTestPath(directory);
};

const launcherPath = join(ROOT, "native-host/install/rinka-host.sh");

test("A3: flakeとlockが入力・package出力・devShellを固定する", () => {
  requireTerms(read("native-host/install/rinka-host-nix.sh.in"), [
    "@bash@", "@node@", "@out@", "RINKA_NODE", "\"$@\"",
  ], "Nix wrapper template");
  const flake = read("flake.nix");
  requireTerms(flake, [
    "inputs = {", "nixpkgs.url", "flake-utils.url", "packages.rinka",
    "nativeBuildInputs = [ nodejs pkgs.curl ];",
    "$out/bin/rinka-host", "$out/share/rinka/extension", "$out/share/rinka/native-host",
    "$out/lib/mozilla/native-messaging-hosts/rinka.json", "RINKA_NODE",
    "${nodejs}/bin/node", "pkgs.curl", "pkgs.jq", "pkgs.openssl",
    "export HOME=\"$TMPDIR\"", "unset RINKA_NODE", "unset RINKA_NIX_BUILD",
    "test/run-tests.ts", "test/feature-tests.ts", "test/distribution-tests.ts",
  ], "flake.nix");
  assert.ok(!flake.includes("export RINKA_NIX_BUILD=0"), "test-only環境変数をnative hostへ漏らさないこと");
  const lockText = read("flake.lock");
  assert.ok(lockText.length > 0, "flake.lockがありません");
  const lock = expectRecord(JSON.parse(lockText), "flake.lock");
  assert.equal(lock.version, 7);
  assert.equal(lock.root, "root");
  const nodes = expectRecord(lock.nodes, "flake.lock nodes");
  const root = expectRecord(nodes.root, "flake.lock root");
  assert.deepEqual(root.inputs, { "flake-utils": "flake-utils", nixpkgs: "nixpkgs" });
  const expectedLocks: ReadonlyArray<readonly [string, string, string]> = [
    ["nixpkgs", "a349d4b3ce421fa2a68b233bf13609665ebf0884", "sha256-CiN1yJeCXmymj87irCF6TEvUCqZU7dRwN0C91bQ5t/Y="],
    ["flake-utils", "cd489559845d81f673a12885576016c65cbe9363", "sha256-o7ey9gEilsxaifqJWnBDlYSKbNWYQYtKwDyXeZU2kaU="],
    ["systems", "d36eeed142f88b5a636f2e3856a53c61654cf29b", "sha256-uuanbkFk8a313Zfrxdcz8Us/yQtaxNnKJtX8v0ZPpd8="],
  ];
  for (const [name, rev, narHash] of expectedLocks) {
    const node = expectRecord(nodes[name], `flake.lock ${name}`);
    const locked = expectRecord(node.locked, `flake.lock ${name} locked`);
    assert.equal(locked.rev, rev, `${name}のrevが固定されていません`);
    assert.equal(locked.narHash, narHash, `${name}のnarHashが固定されていません`);
  }
  requireTerms(read("docs/REFERENCE.ja.md"), [
    "A3", "nix build .#rinka", "nix develop", "RINKA_NODE",
    "result/lib/mozilla/native-messaging-hosts/rinka.json", "RINKA_NIX_BUILD=1", "31テスト",
  ], "docs/REFERENCE.ja.md");
});

test("A3: RINKA_NODEは絶対pathを優先し、PATHのnode無しと不正値を検査する", () => {
  const home = mkdtempSync(join(tmpdir(), "rinka-a3-home-"));
  const cleanPath = pathWithOnly(["dirname", "readlink"]);
  const bash = findExecutable("bash");
  const run = (path: string, node: string) => spawnSync(bash, [launcherPath, "macro", "list"], {
    cwd: ROOT,
    env: { HOME: home, PATH: path, RINKA_NODE: node },
    encoding: "utf8",
    timeout: 15000,
  });
  const withoutNode = run(cleanPath, process.execPath);
  assert.equal(withoutNode.status, 0, `PATHにnodeが無い起動が失敗: ${withoutNode.stdout}\n${withoutNode.stderr}`);
  assert.equal(withoutNode.stdout.trim(), "[]");

  const fakePath = pathWithOnly(["dirname", "readlink"]);
  const fakeNode = join(fakePath, "node");
  writeFileSync(fakeNode, "#!/bin/sh\nexit 99\n");
  chmodSync(fakeNode, 0o755);
  const preferred = run(fakePath, process.execPath);
  assert.equal(preferred.status, 0, `RINKA_NODEがPATHのnodeより優先されない: ${preferred.stdout}\n${preferred.stderr}`);
  assert.equal(preferred.stdout.trim(), "[]");

  const realPath = fixedPath(dirname(process.execPath) + delimiter + cleanPath);
  const relative = run(realPath, "node");
  assert.notEqual(relative.status, 0, "相対pathのRINKA_NODEを拒否していません");
  requireTerms(relative.stderr, ["RINKA_NODE", "絶対path"], "相対pathのerror");

  const notExecutable = join(home, "node-not-executable");
  writeFileSync(notExecutable, "not a node binary\n");
  chmodSync(notExecutable, 0o644);
  const rejected = run(realPath, notExecutable);
  assert.notEqual(rejected.status, 0, "非実行fileのRINKA_NODEを拒否していません");
  requireTerms(rejected.stderr, ["RINKA_NODE", "実行"], "非実行fileのerror");
});

test("A3: PATHにnodeが無くてもhostがreadyを返し、RINKA_NODEをhostへ漏らさない", { timeout: 15000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "rinka-a3-host-"));
  const tokenPath = join(home, "token");
  writeFileSync(tokenPath, "0123456789abcdef0123456789abcdef\n");
  chmodSync(tokenPath, 0o600);
  const cleanPath = pathWithOnly(["dirname", "readlink"]);
  const child = spawn(findExecutable("bash"), [launcherPath], {
    cwd: ROOT,
    env: {
      HOME: home,
      PATH: cleanPath,
      RINKA_NODE: process.execPath,
      RINKA_TOKEN_PATH: tokenPath,
      RINKA_AUDIT_PATH: join(home, "audit.jsonl"),
      RINKA_PORT: "0",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let ready = false;
  let cfg = false;
  const reader = createNativeReader();
  child.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });
  child.stdout.on("data", (data: Buffer) => {
    for (const frame of reader.push(data)) {
      const message = expectRecord(JSON.parse(frame), "A3 host frame");
      if (message.t === "ready") ready = true;
      if (message.t === "cfg") cfg = true;
    }
  });
  try {
    for (let i = 0; i < 200 && (!ready || !cfg) && child.exitCode === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(ready && cfg, `hostのready/cfgが来ない: ${stderr}`);
    const exitCode = await new Promise<number>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(-1);
      }, 5000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code ?? -1);
      });
      child.stdin.end();
    });
    assert.equal(exitCode, 0, `hostの終了が異常: ${stderr}`);
    assert.ok(!read("native-host/src/config.ts").includes('"RINKA_NODE"'), "host側の未知env allowlistを緩めないこと");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
});

const nixBuildEnabled = process.env.RINKA_NIX_BUILD === "1";

test("A3: 実nix buildの出力・manifest・wrapper起動を検査する", {
  skip: nixBuildEnabled ? false : "RINKA_NIX_BUILD=1を指定したNix開発環境で実行する",
  timeout: 240000,
}, () => {
  const buildEnv = { ...process.env, RINKA_NIX_BUILD: "0" };
  delete buildEnv.RINKA_NODE;
  const built = spawnSync(findExecutable("nix"), [
    "--extra-experimental-features", "nix-command flakes",
    "build", ".#rinka", "--no-link", "--print-out-paths",
  ], { cwd: ROOT, env: buildEnv, encoding: "utf8", timeout: 240000 });
  assert.equal(built.status, 0, `nix buildが失敗: ${built.stdout}\n${built.stderr}`);
  const lines = built.stdout.trim().split("\n").filter((line) => line.length > 0);
  const out = lines.length > 0 ? lines[lines.length - 1] : "";
  assert.ok(out.length > 0, "nix buildの出力pathがありません");
  const wrapper = join(out, "bin/rinka-host");
  const manifestPath = join(out, "lib/mozilla/native-messaging-hosts/rinka.json");
  assert.ok(existsSync(wrapper), "bin/rinka-hostがありません");
  assert.ok(existsSync(join(out, "share/rinka/extension/manifest.json")), "extension出力がありません");
  assert.ok(existsSync(join(out, "share/rinka/native-host/src/index.ts")), "native host出力がありません");
  assert.ok(existsSync(join(out, "share/rinka/native-host/install/rinka.json")), "manifest templateがありません");
  const manifest = expectRecord(JSON.parse(readFileSync(manifestPath, "utf8")), "Nix manifest");
  assert.equal(manifest.path, wrapper);
  assert.equal(manifest.type, "stdio");

  const home = mkdtempSync(join(tmpdir(), "rinka-a3-nix-home-"));
  const cleanPath = pathWithOnly(["dirname", "readlink"]);
  const running = spawnSync(wrapper, ["macro", "list"], {
    cwd: ROOT,
    env: { HOME: home, PATH: cleanPath },
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(running.status, 0, `Nix wrapperがPATHのnodeに依存: ${running.stdout}\n${running.stderr}`);
  assert.equal(running.stdout.trim(), "[]");
});
