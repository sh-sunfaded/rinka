/**
 * A6: 0.5.0 への版上げと配布文書の現行状態を固定する。
 * distribution-tests.ts からimportする。AMO申請・署名・実Nix buildは実行しない。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOLS, isWriteTool } from "../native-host/src/tools.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const read = (path: string): string => {
  const absolute = join(ROOT, path);
  return existsSync(absolute) ? readFileSync(absolute, "utf8") : "";
};

const requireTerms = (text: string, terms: readonly string[], what: string): void => {
  for (const term of terms) {
    assert.ok(text.includes(term), `${what}に「${term}」の説明がありません`);
  }
};

test("A6: manifest・flake・MCP SERVER_INFOの版が0.5.0で一致する", () => {
  const manifest = JSON.parse(read("extension/manifest.json"));
  assert.equal(manifest.version, "0.5.0");
  requireTerms(read("flake.nix"), ['version = "0.5.0";'], "flake.nix");
  requireTerms(read("native-host/src/mcp.ts"), ['version: "0.5.0"'], "native-host/src/mcp.ts");
});

test("A6: 27 toolsの内訳とREADMEの支持環境・migration・既知の限界を固定する", () => {
  assert.equal(TOOLS.length, 27);
  const writeCount = TOOLS.filter((tool) => isWriteTool(tool.name)).length;
  assert.equal(writeCount, 13);
  assert.equal(TOOLS.filter((tool) => !isWriteTool(tool.name) && tool.name !== "run_macro").length, 13);
  assert.equal(TOOLS.filter((tool) => tool.name === "run_macro").length, 1);
  requireTerms(read("README.md"), [
    "0.5.0", "A6", "ツール27本", "読み取り13", "書き込み13",
    "Generic Linux", "Nix/NixOS", "Firefox 140", "既知の限界",
    "docs/MIGRATION-0.4-to-0.5.ja.md", "docs/MIGRATION-0.4-to-0.5.en.md",
  ], "README.md");
});

test("A6: READMEと配布文書が0.5.0 candidateと未実施のrelease gateを区別する", () => {
  const readme = read("README.md");
  requireTerms(readme, ["0.5.0", "48テスト", "配布48", "署名済み", "AMO"], "README.md");
  assert.ok(!readme.includes("A6未実施"), "READMEに古いA6未実施の状態を残さない");
  const migrationJa = read("docs/MIGRATION-0.4-to-0.5.ja.md");
  const migrationEn = read("docs/MIGRATION-0.4-to-0.5.en.md");
  requireTerms(migrationJa, ["manifestは `0.5.0`", "A6の版上げは実施済み", "署名済み `0.5.0` XPI", "未実施"], "MIGRATION-0.4-to-0.5.ja.md");
  requireTerms(migrationEn, ["manifest is `0.5.0`", "A6 version bump is implemented", "signed `0.5.0` XPI", "unrun"], "MIGRATION-0.4-to-0.5.en.md");
  assert.ok(!migrationJa.includes("A6の版上げは未実施"), "JA migrationに古いA6未実施を残さない");
  assert.ok(!migrationEn.includes("A6 version bump is not implemented"), "EN migrationに古いA6未実施を残さない");
  requireTerms(read("store/REVIEWER_NOTES.md"), ["version 0.5.0", "A6 version bump is implemented", "AMO validator"], "REVIEWER_NOTES.md");
  requireTerms(read("docs/PRIVACY.ja.md"), ["v0.5.0", "A1〜A6"], "PRIVACY.ja.md");
  requireTerms(read("docs/PRIVACY.en.md"), ["v0.5.0", "A1 through A6"], "PRIVACY.en.md");
});
