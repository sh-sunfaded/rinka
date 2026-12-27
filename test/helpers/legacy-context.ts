/**
 * rinka test/helpers/legacy-context.ts: 既存29件(host部分はGoへ移行)の共有context。
 * 登録moduleから import し、expect族と一時directoryを一箇所に保つ。
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const tmp = mkdtempSync(join(tmpdir(), "rinka-test-"));

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// ---- as断言の代替: 期待形で絞り込む小さなexpect族 ----

export const fail = (what: string): Error => new Error(`テスト内部エラー: ${what}が期待形でない`);

export const expectString = (v: unknown, what: string): string => {
  if (typeof v !== "string") throw fail(what);
  return v;
};

export const expectNumber = (v: unknown, what: string): number => {
  if (typeof v !== "number") throw fail(what);
  return v;
};

export const expectRecord = (v: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(v)) throw fail(what);
  return v;
};

export const expectArray = (v: unknown, what: string): unknown[] => {
  if (!Array.isArray(v)) throw fail(what);
  return v;
};
