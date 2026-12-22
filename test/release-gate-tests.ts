/**
 * rinka test/release-gate-tests.ts: 公開前の文言とfile sizeを機械検査する。
 * release-audit と同じ40,000バイト上限を、repo側の回帰testにも固定する。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SIZE_LIMIT = 40000;
const SKIP_DIRS = new Set([".git", "dist", "node_modules"]);
const BINARY_SUFFIXES = [".png", ".xpi", ".zip", ".gz"];
const FORBIDDEN_WORD = "\u5b9f\u6a5f";
const EM_DASH = "\u2014";

const walk = (dir: string): string[] => {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    if (entry.isFile()) out.push(path);
  }
  return out;
};

const sourceFiles = (): string[] => walk(ROOT)
  .filter((path) => !BINARY_SUFFIXES.some((suffix) => path.endsWith(suffix)))
  .sort();

test("release gate: 公開textに禁止文言とem dashを残さない", () => {
  const findings: string[] = [];
  for (const path of sourceFiles()) {
    const text = readFileSync(path, "utf8");
    const rel = relative(ROOT, path);
    if (text.includes(FORBIDDEN_WORD)) findings.push(`${rel}: 禁止文言`);
    if (text.includes(EM_DASH)) findings.push(`${rel}: em dash`);
  }
  assert.deepEqual(findings, []);
});

test("release gate: READMEの全角括弧を半角へ統一する", () => {
  const text = readFileSync(join(ROOT, "README.md"), "utf8");
  const lines = text.split("\n")
    .map((line, index) => ({ line, number: index + 1 }))
    .filter((entry) => /[（）]/.test(entry.line))
    .map((entry) => String(entry.number));
  assert.deepEqual(lines, []);
});

test("release gate: 各source fileを40,000バイト以下に保つ", () => {
  const findings = sourceFiles()
    .map((path) => ({ path, size: readFileSync(path).byteLength }))
    .filter((entry) => entry.size > SIZE_LIMIT)
    .map((entry) => `${relative(ROOT, entry.path)}: ${entry.size}`);
  assert.deepEqual(findings, []);
});
