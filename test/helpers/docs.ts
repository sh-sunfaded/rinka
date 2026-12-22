import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const createDocReader = (root: string) =>
  (path: string): string => {
    const absolute = join(root, path);
    return existsSync(absolute) ? readFileSync(absolute, "utf8") : "";
  };

export const requireTerms = (text: string, terms: readonly string[], what: string): void => {
  for (const term of terms) {
    assert.ok(text.includes(term), `${what}に「${term}」の説明がありません`);
  }
};
