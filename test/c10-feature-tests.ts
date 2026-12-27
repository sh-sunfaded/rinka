// C10 extension-side post-operation navigation and tool guidance.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { callApi, expectRecord } from "./helpers/common.ts";
import { evaluateExtensionFile, evaluateTestSource } from "./helpers/vm-loader.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const backgroundCommands = () => [
  { cmd: "tabs/navigate", args: { tabId: 7, url: "https://example.invalid/after" } },
  { cmd: "tabs/reload", args: { tabId: 7, bypassCache: false } },
  { cmd: "tabs/back", args: { tabId: 7 } },
  { cmd: "tabs/forward", args: { tabId: 7 } },
  { cmd: "page/click", args: { tabId: 7, selector: "a#top" } },
  { cmd: "page/fill", args: { tabId: 7, fields: [{ selector: "#q", value: "rinka" }], sudoFill: false, sudoFillUrls: [] } },
  { cmd: "page/scroll", args: { tabId: 7, direction: "down", amount: 100 } },
  { cmd: "page/key", args: { tabId: 7, key: "Enter", times: 1 } },
];

const loadBackground = (afterStatus: string, afterUrl: string, failAfter: boolean) => {
  const before = { id: 7, url: "https://example.invalid/", title: "before", active: true, status: "complete" };
  const after = { ...before, url: afterUrl, title: "after", status: afterStatus };
  let gets = 0;
  const listener = () => {};
  const context: Record<string, unknown> = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    document: {},
    fetch: async () => { throw new Error("unexpected extension fetch"); },
    browser: {
      permissions: {
        getAll: async () => ({ data_collection: ["personallyIdentifyingInfo", "authenticationInfo"] }),
        contains: async () => true,
        onAdded: { addListener: listener },
        onRemoved: { addListener: listener },
      },
      runtime: { onMessage: { addListener: listener } },
      action: { onClicked: { addListener: listener }, setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: listener } },
      tabs: {
        onRemoved: { addListener: listener },
        query: async () => [before],
        get: async () => {
          gets += 1;
          if (gets % 2 === 1) return before;
          if (failAfter) throw new Error("post-operation get failed");
          return after;
        },
        update: async () => after,
        reload: async () => {},
        create: async () => before,
        remove: async () => {},
      },
      scripting: { executeScript: async () => { throw new Error("runInPage must be stubbed"); } },
    },
  };
  for (const name of ["guards.js", "errors.js", "capabilities.js", "page-functions.js", "background.js"]) {
    evaluateExtensionFile(ROOT, name, context);
  }
  evaluateTestSource(`
    runInPage = async (tabId, func, args) => {
      if (func === clickFunc) return { element: "a#top" };
      if (func === fillFunc) return { fields: args[0].map((field) => ({ selector: field.selector, valueLength: field.value.length })) };
      if (func === scrollFunc) return { scrollY: 600 };
      if (func === keyFunc) return { key: args[0], times: args[1] };
      return { ok: true };
    };
    mode = "write";
    selfTabs.add(7);
    openedTabs.add(7);
    entryActiveTabId = 7;
    entryActiveTabOrigin = "https://example.invalid";
  `, context);
  return context;
};

test("C10 background: every operation returns an immediate after snapshot and committed only for complete plus URL change", async () => {
  const committed = loadBackground("complete", "https://example.invalid/after", false);
  for (const request of backgroundCommands()) {
    const result = expectRecord(await callApi(committed, "handleReq", [request]), request.cmd);
    assert.equal(result.navigation, "committed", request.cmd);
    assert.equal(expectRecord(result.tabAfter, "tabAfter").url, "https://example.invalid/after", request.cmd);
  }

  const pending = loadBackground("loading", "https://example.invalid/after", false);
  const unknown = loadBackground("complete", "https://example.invalid/", false);
  const missing = loadBackground("complete", "https://example.invalid/after", true);
  for (const request of backgroundCommands()) {
    const pendingResult = expectRecord(await callApi(pending, "handleReq", [request]), request.cmd);
    assert.equal(pendingResult.navigation, "pending", request.cmd);
    const unknownResult = expectRecord(await callApi(unknown, "handleReq", [request]), request.cmd);
    assert.equal(unknownResult.navigation, "unknown", `${request.cmd}: same-URL complete is not committed`);
    const missingResult = expectRecord(await callApi(missing, "handleReq", [request]), request.cmd);
    assert.equal(missingResult.navigation, "unknown", request.cmd);
    assert.equal(missingResult.tabAfter, null, `${request.cmd}: failed after-get is not fabricated`);
  }
});

test("C10 tool guidance: transition expectations direct pending/unknown users to wait_tab", () => {
  const source = readFileSync(join(ROOT, "native-host", "internal", "tools", "macro.go"), "utf8")
    + "\n" + readFileSync(join(ROOT, "native-host", "internal", "tools", "tools.go"), "utf8")
    + "\n" + readFileSync(join(ROOT, "native-host", "internal", "tools", "definitions.json"), "utf8");
  assert.ok(source.includes("wait_tab"), "wait_tab guidance exists");
  assert.ok(source.includes("selectionTruncated"), "select truncation is documented in the tool source");
});
