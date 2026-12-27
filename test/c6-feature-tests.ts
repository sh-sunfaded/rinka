/** test PATH policy: test helperの固定PATHとNix store例外を検査する。C6 macroの検査はnative-hostのgo testへ移行済み。 */

import { test } from "node:test";
import { fixedPath, testPathPolicy } from "./helpers/common.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const tempDir = (name: string): string => mkdtempSync(join(tmpdir(), `rinka-c6-${name}-`));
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

