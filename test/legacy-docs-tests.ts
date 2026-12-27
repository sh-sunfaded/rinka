/** Documentation consistency checks that do not import the native host. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expectArray, expectRecord, expectString } from "./helpers/common.ts";
import { ROOT } from "./helpers/extension-context.ts";

export const registerLegacyDocsTests = (): void => {
  test("docs: tool catalog and README counts agree", () => {
    const raw: unknown = JSON.parse(readFileSync(join(ROOT, "native-host/internal/tools/definitions.json"), "utf8"));
    const definitions = expectArray(raw, "tool definitions");
    assert.equal(definitions.length, 27);
    const readme = readFileSync(join(ROOT, "docs/REFERENCE.ja.md"), "utf8");
    assert.ok(readme.includes("## ツール27本(読み取り13＋書き込み13＋マクロ1)"));
  });

  test("docs: manifest, flake, and MCP server versions agree", () => {
    const raw: unknown = JSON.parse(readFileSync(join(ROOT, "extension/manifest.json"), "utf8"));
    const manifest = expectRecord(raw, "manifest");
    const version = expectString(manifest.version, "manifest version");
    const flake = readFileSync(join(ROOT, "flake.nix"), "utf8");
    assert.ok(flake.includes(`version = "${version}";`));
    const mcp = readFileSync(join(ROOT, "native-host/internal/mcp/mcp.go"), "utf8");
    assert.ok(mcp.includes(`\"version\": \"${version}\"`));
  });
};
