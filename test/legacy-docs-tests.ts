/**
 * rinka test/legacy-docs-tests.ts: 既存110件の分割登録module。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TOOLS, isWriteTool } from "../native-host/src/tools.ts";
import { SERVER_INFO } from "../native-host/src/mcp.ts";
import { isRecord } from "../native-host/src/types.ts";
import { ROOT, expectString } from "./helpers/legacy-context.ts";
import { LEGACY_TEST_FILES } from "./helpers/legacy-test-files.ts";

export const registerLegacyDocsTests = (): void => {
  // ============ 10. docs整合（README表記・バージョンずれの機械検査・仕様会議第3回P6） ============

  test("docs: READMEのツール数表記は実装（TOOLS）と一致する", () => {
    const readme = readFileSync(join(ROOT, "docs/REFERENCE.ja.md"), "utf8");
    const write = TOOLS.filter((t) => isWriteTool(t.name)).length;
    const macro = 1;
    const read = TOOLS.length - write - macro;
    assert.ok(
      readme.includes(`## ツール${TOOLS.length}本(読み取り${read}＋書き込み${write}＋マクロ${macro})`),
      "見出しの総数と内訳が実装と一致していること"
    );
  });

  test("docs: manifest・flake.nix・SERVER_INFOのバージョンは一致する", () => {
    const manifestRaw: unknown = JSON.parse(readFileSync(join(ROOT, "extension", "manifest.json"), "utf8"));
    const manifestVersion = isRecord(manifestRaw) ? expectString(manifestRaw.version, "manifest version") : "";
    const flake = readFileSync(join(ROOT, "flake.nix"), "utf8");
    const flakeMatch = flake.match(/version\s*=\s*"([^"]+)"/);
    const flakeVersion = flakeMatch === null ? "" : flakeMatch[1];
    assert.equal(flakeVersion, manifestVersion, "flake.nixがmanifestに揃っていること");
    assert.equal(SERVER_INFO.version, manifestVersion, "SERVER_INFOがmanifestに揃っていること");
  });

  test("docs: READMEのテスト数表記はlegacy moduleのtest件数と一致する", () => {
    const src = LEGACY_TEST_FILES.map((name) => readFileSync(join(ROOT, "test", name), "utf8")).join("\n");
    const count = src.split("\n").filter((line) => line.trimStart().startsWith("test(")).length;
    const readme = readFileSync(join(ROOT, "docs/REFERENCE.ja.md"), "utf8");
    let stated = "";
    let searchFrom = 0;
    while (stated === "") {
      const markerAt = readme.indexOf("テスト", searchFrom);
      if (markerAt < 0) break;
      let numberStart = markerAt;
      while (numberStart > 0 && readme[numberStart - 1] >= "0" && readme[numberStart - 1] <= "9") {
        numberStart -= 1;
      }
      if (numberStart < markerAt) stated = readme.slice(numberStart, markerAt);
      searchFrom = markerAt + 1;
    }
    assert.equal(stated, String(count), "READMEの「Nテスト」表記がずれたら更新する");
    const loader = readFileSync(join(ROOT, "test", "helpers", "vm-loader.ts"), "utf8");
    assert.ok(!loader.includes("new Function"), "テストloaderにFunction constructorを残さない");
  });


};
