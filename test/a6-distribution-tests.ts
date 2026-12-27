/** A6: version and distribution-document consistency without host imports. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectArray, expectRecord, expectString } from "./helpers/common.ts";
import { createDocReader, requireTerms } from "./helpers/docs.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = createDocReader(ROOT);

test("A6: manifest, flake, and MCP server versions agree at 0.5.0", () => {
  const raw: unknown = JSON.parse(read("extension/manifest.json"));
  const manifest = expectRecord(raw, "manifest");
  assert.equal(expectString(manifest.version, "manifest version"), "0.5.0");
  requireTerms(read("flake.nix"), ['version = "0.5.0";'], "flake.nix");
  requireTerms(read("native-host/internal/mcp/mcp.go"), ['\"version\": \"0.5.0\"'], "native-host/internal/mcp/mcp.go");
});

test("A6: 27 tools and the documented support boundary remain fixed", () => {
  const raw: unknown = JSON.parse(read("native-host/internal/tools/definitions.json"));
  const tools = expectArray(raw, "tool definitions");
  assert.equal(tools.length, 27);
  const registry = read("native-host/internal/tools/tools.go");
  const writeBlock = /writeTools\s*=\s*map\[string\]bool\{([\s\S]*?)\n[\t ]*\}/.exec(registry);
  assert.ok(writeBlock !== null);
  assert.equal((writeBlock[1].match(/\"[a-z_]+\": true/g) ?? []).length, 13);
  assert.equal(tools.filter((tool) => expectRecord(tool, "tool").name === "run_macro").length, 1);
  requireTerms(read("docs/REFERENCE.ja.md"), [
    "0.5.0", "A6", "ツール27本", "読み取り13", "書き込み13",
    "Generic Linux", "Nix/NixOS", "Firefox 140", "既知の限界", "Go",
    "docs/MIGRATION-0.4-to-0.5.ja.md", "docs/MIGRATION-0.4-to-0.5.en.md",
  ], "docs/REFERENCE.ja.md");
});

test("A6: release gates and unrun checks remain distinct", () => {
  const readme = read("docs/REFERENCE.ja.md");
  requireTerms(readme, ["0.5.0", "tools/test.sh", "署名済み", "AMO"], "docs/REFERENCE.ja.md");
  assert.ok(!readme.includes("A6未実施"));
  const migrationJa = read("docs/MIGRATION-0.4-to-0.5.ja.md");
  const migrationEn = read("docs/MIGRATION-0.4-to-0.5.en.md");
  requireTerms(migrationJa, ["manifestは `0.5.0`", "A6の版上げは実施済み", "署名済み `0.5.0` XPI", "未実施"], "MIGRATION-0.4-to-0.5.ja.md");
  requireTerms(migrationEn, ["manifest is `0.5.0`", "A6 version bump is implemented", "signed `0.5.0` XPI", "unrun"], "MIGRATION-0.4-to-0.5.en.md");
  requireTerms(read("store/REVIEWER_NOTES.md"), ["version 0.5.0", "A6 version bump is implemented", "AMO validator"], "REVIEWER_NOTES.md");
  requireTerms(read("docs/PRIVACY.ja.md"), ["v0.5.0", "A1〜A6"], "PRIVACY.ja.md");
  requireTerms(read("docs/PRIVACY.en.md"), ["v0.5.0", "A1 through A6"], "PRIVACY.en.md");
});
