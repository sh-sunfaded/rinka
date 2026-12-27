import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord } from "./common.ts";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const tmp = mkdtempSync(join(tmpdir(), "rinka-extension-test-"));

export const fail = (what: string): Error => new Error(`テスト内部エラー: ${what}`);

export const expectString = (value: unknown, what: string): string => {
  if (typeof value !== "string") throw fail(what);
  return value;
};

export const expectNumber = (value: unknown, what: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw fail(what);
  return value;
};

export const expectRecord = (value: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(value)) throw fail(what);
  return value;
};

export const expectArray = (value: unknown, what: string): unknown[] => {
  if (!Array.isArray(value)) throw fail(what);
  return value;
};
