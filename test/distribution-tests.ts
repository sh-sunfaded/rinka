/**
 * rinka test/distribution-tests.ts: 配布・privacy文書と実装の一致検査。
 * B0: data inventory。既存 suite とは独立に実行する。
 *
 * 実行: node --experimental-strip-types --no-warnings test/distribution-tests.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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

test("B0: storage・cookie・IndexedDB・fetch headerの境界を固定する", () => {
  requireTerms(read(JA), [
    "指定キー", "document.cookie", "HttpOnly", "cookies API", "指定したDB",
    "新規作成", "Authorization", "名前とバイト長",
  ], JA);
  requireTerms(read(EN), [
    "specified key", "document.cookie", "HttpOnly", "cookies API", "specified database",
    "create", "Authorization", "names and byte lengths",
  ], EN);
});

test("B0: 現行manifestのdata collection申告と文書が一致する", () => {
  const manifest = expectRecord(JSON.parse(read("extension/manifest.json")), "manifest");
  const settings = expectRecord(manifest.browser_specific_settings, "browser_specific_settings");
  const gecko = expectRecord(settings.gecko, "gecko");
  const collection = expectRecord(gecko.data_collection_permissions, "data_collection_permissions");
  const required = collection.required;
  assert.ok(Array.isArray(required), "data collection required が配列ではありません");
  assert.deepEqual(required, ["browsingActivity", "websiteContent"]);
  for (const path of [JA, EN]) {
    const text = read(path);
    for (const category of required) assert.ok(text.includes(category), `${path}に${category}がありません`);
    assert.ok(text.includes("B1"), `${path}にtaxonomy最終化がB1へ残っている旨がありません`);
  }
});

test("B0: ページデータが外部へ出ないという矛盾した断定を配布文書に残さない", () => {
  const targets = ["README.md", JA, EN];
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
  assert.ok(read("README.md").includes("docs/PRIVACY.ja.md"), "READMEからJA privacy文書へリンクしていません");
  assert.ok(read("README.md").includes("docs/PRIVACY.en.md"), "READMEからEN privacy文書へリンクしていません");
});
