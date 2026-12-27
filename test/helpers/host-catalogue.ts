/**
 * rinka test/helpers/host-catalogue.ts: Go hostのtool catalogueと版をsourceから読む。
 * host本体の挙動はnative-hostのgo testで検査し、ここは文書・配布との整合だけに使う。
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HOST = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "native-host", "internal", "host");

export type HostTool = { name: string; description: string; inputSchema: unknown };

const parseTools = (): HostTool[] => {
  const raw: unknown = JSON.parse(readFileSync(join(HOST, "tools.json"), "utf8"));
  if (!Array.isArray(raw)) throw new Error("tools.jsonが配列でない");
  return raw.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) throw new Error("tools.jsonの要素が不正");
    const name: unknown = Reflect.get(entry, "name");
    const description: unknown = Reflect.get(entry, "description");
    if (typeof name !== "string" || typeof description !== "string") throw new Error("tools.jsonの名前・説明が不正");
    return { name, description, inputSchema: Reflect.get(entry, "inputSchema") };
  });
};

const definitions = readFileSync(join(HOST, "tool_definitions.go"), "utf8");
const writeBlock = /writeTools\s*=\s*\[\]string\{([^}]*)\}/.exec(definitions);
const WRITE_TOOLS = new Set(writeBlock === null ? [] : [...writeBlock[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]));

export const TOOLS: readonly HostTool[] = parseTools();
export const isWriteTool = (name: string): boolean => WRITE_TOOLS.has(name);

const version = /ServerVersion\s*=\s*"([^"]+)"/.exec(readFileSync(join(HOST, "mcp.go"), "utf8"));
export const SERVER_VERSION: string = version === null ? "" : version[1];
