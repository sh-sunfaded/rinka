/**
 * rinka test/helpers/legacy-context.ts: 既存110件の共有context。
 * 登録moduleから import し、FakeBackend・expect族・固定clockを一箇所に保つ。
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAudit } from "../../native-host/src/audit.ts";
import type { Config } from "../../native-host/src/config.ts";
import { isRecord } from "../../native-host/src/types.ts";
import type { Backend, BackendMode, FillField, HttpHeader, PageKey } from "../../native-host/src/types.ts";
import type { ToolDeps } from "../../native-host/src/tools.ts";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const tmp = mkdtempSync(join(tmpdir(), "rinka-test-"));
export const TOKEN = "x".repeat(40);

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

export const testConfig = (over: Partial<Config> = {}): Config => {
  return {
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    readMaxBytes: 65536,
    screenshotMaxBytes: 4194304,
    historyMaxRows: 20,
    auditPath: "/dev/null",
    macrosPath: join(tmp, "macros.json"),
    macroAdmin: false,
    writeTimeoutSec: 1800,
    sudoFill: false,
    sudoFillUrls: [],
    fillMaxBytes: 4096,
    macroBudgetSec: 300,
  sliceChars: 100000,
    macroMaxResponseBytes: null,
    ...over,
  };
};

// ---------------- FakeBackend（closure。class不使用） ----------------

export const createFakeBackend = (): Backend & { mode: BackendMode; seen: string[] } => {
  const fake: Backend & { mode: BackendMode; seen: string[] } = {
    /** host側modeガードのテスト用。初期read・test内で write に切替可能。 */
    mode: "read",
    seen: [],
    getMode: (): BackendMode => fake.mode,
    // 既存110件はB2/C3/C4前の成功経路を回帰検査する。既定OFFの証明はfeature-tests側の空consentで行う。
    getCapabilities: () => ["personallyIdentifyingInfo", "authenticationInfo"],
    getStorageAreas: () => ["local", "session", "cookie"],
    listTabs: async () => ({ tabs: [{ tabId: 7, url: "https://example.invalid/a", title: "例A", active: true }] }),
    readTab: async (tabId: number) => ({ tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, text: "本文SECRETTEXT-MARKERだよ" }),
    screenshot: async (tabId: number) => ({ tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, base64: "QUJDRA==" }),
    searchHistory: async (query: string, limit: number) => [{ url: `https://example.invalid/?q=${query}&limit=${limit}`, title: "検索", visitCount: 3, lastVisit: "2026-11-20T00:00:00.000Z" }],
    selectOptions: async (tabId: number, selector: string) => ({
      tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true },
      selects: [{ index: 0, id: "pref", name: `sel:${selector}`, multiple: false, optionCount: 2, options: [
        { value: "a", text: "A択 SECRETOPT-MARKER", selected: true },
        { value: "b", text: "B択", selected: false },
      ] }],
    }),
    pageProbe: async (tabId: number, selector: string, limit: number) => ({
      tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true },
      total: 3,
      elements: [{ index: 0, tag: "a", id: `probe:${selector}`, classes: ["btn", "primary"], text: "要素SECRETPROBE-MARKER", href: "https://example.invalid/link", src: null, value: null, rect: { x: 1, y: 2, w: 30, h: 40 }, center: { x: 16, y: 22 }, visible: true }, { index: 1, tag: "input", id: "", classes: [], text: "", href: null, src: "https://example.invalid/probe-src.png", value: " SECRETVALUE-MARKER", rect: { x: 0, y: 0, w: 10, h: 10 }, center: { x: 5, y: 5 }, visible: true }].slice(0, limit >= 1 ? limit : 20),
    }),
    tableRead: async (tabId: number, selector: string, limit: number) => ({
      tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true },
      tables: [{ index: 0, id: `table:${selector}`, headers: ["列A", "列B"], rows: [["1", "2"], ["SECRETTABLE-MARKER", "4"]], rowCount: 2 }].slice(0, limit >= 1 ? limit : 4),
    }),
    waitTab: async (tabId: number, urlContains: string | null, textContains: string | null, timeoutSec: number) => ({
      tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true },
      matched: urlContains !== null ? "url" : textContains !== null ? "text" : null,
      elapsedMs: 42 + timeoutSec,
    }),
    fetchUrl: async (url: string, method: "GET" | "HEAD", headers: HttpHeader[]) => {
      fake.seen.push(`fetch:${method}:${url}:${headers.length}`);
      return { status: 200, ok: true, contentType: "application/json", body: "本文SECRETFETCH-MARKERだよ" };
    },
    fetchPage: async (tabId: number, url: string, method: "GET" | "HEAD") => {
      fake.seen.push(`page-fetch:${tabId}:${method}:${url}`);
      return {
        tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true },
        url,
        method,
        responseUrl: url,
        status: 200,
        ok: true,
        contentType: "text/plain",
        body: method === "HEAD" ? "" : "本文SECRETPAGEFETCH-MARKERだよ",
      };
    },
    readStorage: async (tabId: number, key: string, area: "local" | "session") => {
      fake.seen.push(`storage:${tabId}:${key}`);
      if (key === "absent") return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, value: null, exists: false, truncated: false };
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, value: `値SECRETSTORAGE-MARKER(${key})`, exists: true, truncated: false };
    },

    // ---- v2 書込み（modeフィールドでtest側が制御。mode="write"のときだけ呼ばれる想定） ----
    openTab: async (url: string, active: boolean) => {
      fake.seen.push(`open:${url}:${active}`);
      return { tab: { tabId: 99, url, title: "開いた", active } };
    },
    closeTab: async (tabId: number) => {
      fake.seen.push(`close:${tabId}`);
      return { tab: { tabId, url: "https://example.invalid/before", title: "閉じた", active: true } };
    },
    activateTab: async (tabId: number) => {
      fake.seen.push(`activate:${tabId}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true } };
    },
    navigateTab: async (tabId: number, url: string) => {
      fake.seen.push(`navigate:${tabId}:${url}`);
      return { tab: { tabId, url: "https://example.invalid/before", title: "前", active: true }, tabAfter: { tabId, url, title: "後", active: true }, navigation: "committed" };
    },
    reloadTab: async (tabId: number, bypassCache: boolean) => {
      fake.seen.push(`reload:${tabId}:${bypassCache}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, tabAfter: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, navigation: "unknown" };
    },
    goTab: async (tabId: number, dir: "back" | "forward") => {
      fake.seen.push(`go:${tabId}:${dir}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, tabAfter: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, navigation: "unknown" };
    },
    pageClick: async (tabId: number, target: { selector?: string; x?: number; y?: number }) => {
      const desc = target.selector !== undefined ? target.selector : `${target.x ?? "?"},${target.y ?? "?"}`;
      fake.seen.push(`click:${tabId}:${desc}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, tabAfter: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, navigation: "unknown", element: "a#top" };
    },
    pageFill: async (tabId: number, fields: FillField[], sudo: { fill: boolean; urls: string[] }) => {
      fake.seen.push(`fill:${tabId}:${fields.length}:${sudo.fill}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, tabAfter: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, navigation: "unknown", fields: fields.map((f) => ({ selector: f.selector, valueLength: f.value.length })) };
    },
    pageScroll: async (tabId: number, direction: "up" | "down", amount: number) => {
      fake.seen.push(`scroll:${tabId}:${direction}:${amount}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, tabAfter: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, navigation: "unknown", scrollY: 600 };
    },
    pageKey: async (tabId: number, key: PageKey, times: number) => {
      fake.seen.push(`key:${tabId}:${key}:${times}`);
      return { tab: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, tabAfter: { tabId, url: "https://example.invalid/a", title: "例A", active: true }, navigation: "unknown", key, times };
    },
  };
  return fake;
};


export const fixedClock = (): string => "2026-11-22T00:00:00.000Z";

export const toolDeps = (cfg: Partial<Config> = {}): ToolDeps => {
  return { config: testConfig(cfg), audit: createAudit(join(tmp, "tools-audit.jsonl"), fixedClock), backend: createFakeBackend(), now: () => 0 };
};
export const toolDeps2 = (backend: Backend, cfg: Partial<Config> = {}): ToolDeps => {
  return { config: testConfig(cfg), audit: createAudit(join(tmp, "tools-audit.jsonl"), fixedClock), backend, now: () => 0 };
};


export const macroDeps = (logName: string, backend: ReturnType<typeof createFakeBackend> = createFakeBackend(), now: () => number = () => 0): ToolDeps => {
  return { config: testConfig(), audit: createAudit(join(tmp, logName), fixedClock), backend, now };
};

