import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { createAddonBackend } from "../../native-host/src/backend.ts";
import type { AddonBackend } from "../../native-host/src/backend.ts";
import { createAudit } from "../../native-host/src/audit.ts";
import type { ToolDeps } from "../../native-host/src/tools.ts";
import { isRecord } from "../../native-host/src/types.ts";
import { parseOutgoingRequest, testConfig } from "./common.ts";

export const macroPath = (home: string): string => join(home, ".config", "rinka", "macros.json");

export type MacroHarnessOptions = {
  label: string;
  title: string;
  mode: "read" | "write";
  macroMaxResponseBytes?: number | null;
  nowValues?: number[];
};

export const createMacroHarness = (home: string, options: MacroHarnessOptions) => {
  const path = macroPath(home);
  const auditPath = join(home, "audit.jsonl");
  const requests: Record<string, unknown>[] = [];
  let backend: AddonBackend | null = null;
  backend = createAddonBackend((outgoing) => {
    requests.push(outgoing);
    const { id, cmd, args } = parseOutgoingRequest(outgoing, options.label);
    if (backend === null) throw new Error(`${options.label} test backend: initialization failed`);
    const tab = { tabId: 99, url: "https://example.invalid/", title: options.title, active: true };
    let result: Record<string, unknown>;
    if (cmd === "tabs/list") {
      result = { tabs: [tab] };
    } else if (cmd === "tabs/open") {
      result = { tab: { ...tab, url: typeof args.url === "string" ? args.url : tab.url } };
    } else if (cmd === "tabs/read") {
      result = { tab, text: "界".repeat(120) };
    } else if (cmd === "page/fill") {
      const fields = Array.isArray(args.fields) ? args.fields : [];
      result = {
        tab,
        tabAfter: tab,
        navigation: "unknown",
        fields: fields.map((field) => {
          if (!isRecord(field) || typeof field.selector !== "string" || typeof field.value !== "string") {
            throw new Error(`${options.label} test backend: invalid fill field`);
          }
          return { selector: field.selector, valueLength: field.value.length };
        }),
      };
    } else if (cmd === "page/scroll") {
      result = { tab, tabAfter: tab, navigation: "unknown", scrollY: 600 };
    } else if (cmd === "tabs/close") {
      result = { tab };
    } else {
      throw new Error(`${options.label} test backend: unexpected cmd ${cmd}`);
    }
    backend.onMessage({ t: "resp", id, ok: true, result });
  });
  if (backend === null) throw new Error(`${options.label} test backend: initialization failed`);
  backend.onMessage({ t: "mode", v: options.mode });
  backend.onMessage({
    t: "capabilities",
    dataCollection: ["personallyIdentifyingInfo", "authenticationInfo"],
    storageAreas: ["local", "session", "cookie", "indexeddb"],
  });
  const nowValues = options.nowValues ?? [0];
  if (nowValues.length === 0) throw new Error(`${options.label} test backend: nowValues is empty`);
  let nowIndex = 0;
  const deps: ToolDeps = {
    config: testConfig(home, {
      auditPath,
      macrosPath: path,
      macroMaxResponseBytes: options.macroMaxResponseBytes ?? null,
    }),
    audit: createAudit(auditPath, () => "2026-12-20T00:00:00.000Z"),
    backend,
    now: () => nowValues[Math.min(nowIndex++, nowValues.length - 1)],
  };
  return { deps, path, auditPath, requests };
};

export const requestCommands = (requests: Record<string, unknown>[]): unknown[] =>
  requests.map((request) => request.cmd);

export const auditText = (path: string): string => existsSync(path) ? readFileSync(path, "utf8") : "";
