/**
 * rinka native-host/src/tool-validation.ts: MCP工具の引数検査。
 * 副作用なしで、正規化済みの実行計画を返す。
 */

import { validateMacroName } from "./macros.ts";
import { isPageKey, isRecord } from "./types.ts";
import type { PageKey, PageRequest, StorageArea } from "./types.ts";
import type { Config } from "./config.ts";
import { requireExactArgs, requireTabId, requireHttpUrl, requirePageFetchUrl, requireFields, requireFetchHeaders } from "./tool-helpers.ts";

// ============================================================
// v3 検査半分: 引数を検査して正規化済みの実行計画を返す（副作用なし・backend/監査に触らない）。
// run_macro の dryRun（既定true）と受付時静的検査がこの半分だけを回す。
// エラー文言は従来のcallToolと同一（テストが照合している）。
// ============================================================

export type ValidatedTool =
  | { tool: "list_tabs" }
  | { tool: "read_tab"; tabId: number; page: PageRequest }
  | { tool: "screenshot"; tabId: number }
  | { tool: "search_history"; query: string; limit: number }
  | { tool: "select_options"; tabId: number; selector: string }
  | { tool: "page_probe"; tabId: number; selector: string; limit: number }
  | { tool: "table_read"; tabId: number; selector: string; limit: number }
  | { tool: "wait_tab"; tabId: number; urlContains: string | null; textContains: string | null; timeoutSec: number }
  | { tool: "fetch_url"; url: string; method: "GET" | "HEAD"; headers: { name: string; value: string }[]; page: PageRequest }
  | { tool: "fetch_page"; tabId: number; url: string; method: "GET" | "HEAD"; page: PageRequest }
  | { tool: "read_storage"; tabId: number; key: string; area: StorageArea; database?: string; store?: string; page: PageRequest }
  | { tool: "macro_list" }
  | { tool: "macro_show"; name: string }
  | { tool: "macro_add"; name: string; steps: unknown }
  | { tool: "macro_delete"; name: string }
  | { tool: "open_tab"; url: string; active: boolean }
  | { tool: "close_tab"; tabId: number }
  | { tool: "activate_tab"; tabId: number }
  | { tool: "navigate_tab"; tabId: number; url: string }
  | { tool: "reload_tab"; tabId: number; bypassCache: boolean }
  | { tool: "go_back"; tabId: number }
  | { tool: "go_forward"; tabId: number }
  | { tool: "page_click"; tabId: number; target: { selector: string } | { x: number; y: number } }
  | { tool: "page_fill"; tabId: number; fields: { selector: string; value: string }[] }
  | { tool: "page_scroll"; tabId: number; direction: "up" | "down"; amount: number }
  | { tool: "page_key"; tabId: number; key: PageKey; times: number };

const COOKIE_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,200}$/;

// C11: offset/limit は Unicode コードポイント単位。limit 省略時は config.sliceChars。
const requirePageRequest = (args: Record<string, unknown>, config: Config): PageRequest => {
  const offsetArg = args.offset;
  const offset = offsetArg === undefined ? 0 : offsetArg;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("offset は0以上の安全な整数で指定してください");
  }
  const limitArg = args.limit;
  const limit = limitArg === undefined ? config.sliceChars : limitArg;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > config.sliceChars) {
    throw new Error(`limit は1〜${config.sliceChars}の整数で指定してください`);
  }
  return { offset, limit, explicit: offsetArg !== undefined || limitArg !== undefined };
};

export const validateToolArgs = (name: string, rawArgs: unknown, config: Config): ValidatedTool => {
  const args = isRecord(rawArgs) ? rawArgs : {};

  if (name === "list_tabs") {
    return { tool: "list_tabs" };
  }

  if (name === "read_tab") {
    return { tool: "read_tab", tabId: requireTabId(args), page: requirePageRequest(args, config) };
  }

  if (name === "screenshot") {
    return { tool: "screenshot", tabId: requireTabId(args) };
  }

  if (name === "search_history") {
    const query = args.query;
    if (typeof query !== "string" || query.length === 0) {
      throw new Error("query は空でない文字列で指定してください");
    }
    const limitArg = args.limit;
    const limit = limitArg === undefined ? config.historyMaxRows : limitArg;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
      throw new Error("limit は正の整数で指定してください");
    }
    return { tool: "search_history", query, limit };
  }

  if (name === "select_options") {
    const tabId = requireTabId(args);
    const selector = args.selector;
    if (typeof selector !== "string" || selector.length === 0 || selector.length > 500) {
      throw new Error("selector は1〜500字の文字列で指定してください");
    }
    return { tool: "select_options", tabId, selector };
  }

  if (name === "page_probe") {
    const tabId = requireTabId(args);
    const selector = args.selector;
    if (typeof selector !== "string" || selector.length === 0 || selector.length > 500) {
      throw new Error("selector は1〜500字の文字列で指定してください");
    }
    const limitArg = args.limit;
    const limit = limitArg === undefined ? 20 : limitArg;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new Error("limit は1〜50の整数で指定してください");
    }
    return { tool: "page_probe", tabId, selector, limit };
  }

  if (name === "table_read") {
    const tabId = requireTabId(args);
    const selector = args.selector;
    if (typeof selector !== "string" || selector.length === 0 || selector.length > 500) {
      throw new Error("selector は1〜500字の文字列で指定してください");
    }
    const limitArg = args.limit;
    const limit = limitArg === undefined ? 4 : limitArg;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 8) {
      throw new Error("limit は1〜8の整数で指定してください");
    }
    return { tool: "table_read", tabId, selector, limit };
  }

  if (name === "wait_tab") {
    const tabId = requireTabId(args);
    const cond = (label: string, v: unknown): string | null => {
      if (v === undefined || v === null) return null;
      if (typeof v !== "string" || v.length === 0 || v.length > 2000) {
        throw new Error(`${label} は1〜2000字の文字列で指定してください`);
      }
      return v;
    };
    const urlContains = cond("urlContains", args.urlContains);
    const textContains = cond("textContains", args.textContains);
    if (urlContains === null && textContains === null) {
      throw new Error("urlContains か textContains のどちらかは必須です");
    }
    const timeoutArg = args.timeoutSec;
    const timeoutSec = timeoutArg === undefined ? 5 : timeoutArg;
    if (typeof timeoutSec !== "number" || !Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 10) {
      throw new Error("timeoutSec は1〜10の整数で指定してください");
    }
    return { tool: "wait_tab", tabId, urlContains, textContains, timeoutSec };
  }

  if (name === "fetch_url") {
    const url = requireHttpUrl(args.url);
    const methodArg = args.method === undefined ? "GET" : args.method;
    if (methodArg !== "GET" && methodArg !== "HEAD") {
      throw new Error('method は "GET" または "HEAD" で指定してください');
    }
    return { tool: "fetch_url", url, method: methodArg, headers: requireFetchHeaders(args.headers), page: requirePageRequest(args, config) };
  }

  if (name === "fetch_page") {
    const allowed = new Set(["tabId", "url", "method", "offset", "limit"]);
    for (const key of Object.keys(args)) {
      if (!allowed.has(key)) throw new Error(`fetch_page: headers・credential/redirect上書き・関数・未知の引数は受付けません: ${key}`);
    }
    const tabId = requireTabId(args);
    const url = requirePageFetchUrl(args.url);
    const methodArg = args.method === undefined ? "GET" : args.method;
    if (methodArg !== "GET" && methodArg !== "HEAD") {
      throw new Error('fetch_page: method は "GET" または "HEAD" で指定してください');
    }
    return { tool: "fetch_page", tabId, url, method: methodArg, page: requirePageRequest(args, config) };
  }

  if (name === "read_storage") {
    const allowed = new Set(["tabId", "key", "area", "database", "store", "offset", "limit"]);
    for (const key of Object.keys(args)) {
      if (!allowed.has(key)) throw new Error(`read_storage: 未知の引数は受付けません: ${key}`);
    }
    const tabId = requireTabId(args);
    const key = args.key;
    if (typeof key !== "string" || key.length === 0 || key.length > 200) {
      throw new Error("key は1〜200字の文字列で指定してください");
    }
    const area = args.area === undefined ? "local" : args.area;
    if (area !== "local" && area !== "session" && area !== "cookie" && area !== "indexeddb") {
      throw new Error("read_storage: area は local・session・cookie・indexeddb で指定してください");
    }
    if (area === "cookie" && !COOKIE_NAME.test(key)) {
      throw new Error("read_storage: cookie の key は1〜200字のASCII tokenで指定してください");
    }
    const page = requirePageRequest(args, config);
    const hasDatabase = Object.prototype.hasOwnProperty.call(args, "database");
    const hasStore = Object.prototype.hasOwnProperty.call(args, "store");
    if (area === "indexeddb") {
      const database = args.database;
      const store = args.store;
      if (!hasDatabase || !hasStore || typeof database !== "string" || database.length === 0 || database.length > 200 ||
          typeof store !== "string" || store.length === 0 || store.length > 200) {
        throw new Error("read_storage: indexeddb の database と store は1〜200字の文字列で必須です");
      }
      return { tool: "read_storage", tabId, key, area, database, store, page };
    }
    if (hasDatabase || hasStore) {
      throw new Error("read_storage: database と store は indexeddb だけに指定できます");
    }
    return { tool: "read_storage", tabId, key, area, page };
  }

  if (name === "macro_list") {
    requireExactArgs(name, args, [], []);
    return { tool: "macro_list" };
  }

  if (name === "macro_show") {
    requireExactArgs(name, args, ["name"], ["name"]);
    return { tool: "macro_show", name: validateMacroName(args.name) };
  }

  if (name === "macro_add") {
    requireExactArgs(name, args, ["name", "steps"], ["name", "steps"]);
    return { tool: "macro_add", name: validateMacroName(args.name), steps: args.steps };
  }

  if (name === "macro_delete") {
    requireExactArgs(name, args, ["name"], ["name"]);
    return { tool: "macro_delete", name: validateMacroName(args.name) };
  }

  if (name === "open_tab") {
    const url = requireHttpUrl(args.url);
    const activeArg = args.active === undefined ? true : args.active;
    if (typeof activeArg !== "boolean") throw new Error("active は true/false で指定してください");
    return { tool: "open_tab", url, active: activeArg };
  }

  if (name === "close_tab") {
    return { tool: "close_tab", tabId: requireTabId(args) };
  }

  if (name === "activate_tab") {
    return { tool: "activate_tab", tabId: requireTabId(args) };
  }

  if (name === "navigate_tab") {
    const tabId = requireTabId(args);
    const url = requireHttpUrl(args.url);
    return { tool: "navigate_tab", tabId, url };
  }

  if (name === "reload_tab") {
    const tabId = requireTabId(args);
    const bypassCacheArg = args.bypassCache === undefined ? false : args.bypassCache;
    if (typeof bypassCacheArg !== "boolean") throw new Error("bypassCache は true/false で指定してください");
    return { tool: "reload_tab", tabId, bypassCache: bypassCacheArg };
  }

  if (name === "go_back" || name === "go_forward") {
    return { tool: name, tabId: requireTabId(args) };
  }

  if (name === "page_click") {
    const tabId = requireTabId(args);
    const selector = args.selector;
    const x = args.x;
    const y = args.y;
    const hasSelector = typeof selector === "string" && selector.length > 0;
    const hasXY = typeof x === "number" && typeof y === "number";
    if (hasSelector === hasXY) {
      throw new Error("selector または (x, y) のどちらか一方を指定してください");
    }
    if (hasSelector) {
      if (typeof selector !== "string") throw new Error("selector は文字列で指定してください"); // 絞り込み（型面の保険）
      if (selector.length > 500) throw new Error("selector は500字までです");
      return { tool: "page_click", tabId, target: { selector } };
    }
    if (typeof x !== "number" || typeof y !== "number") throw new Error("x/y は数値で指定してください"); // 絞り込み（型面の保険）
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x > 20000 || y > 20000) {
      throw new Error("x/y は0〜20000の整数で指定してください");
    }
    return { tool: "page_click", tabId, target: { x, y } };
  }

  if (name === "page_fill") {
    const tabId = requireTabId(args);
    const fields = requireFields(args.fields, config.fillMaxBytes);
    return { tool: "page_fill", tabId, fields };
  }

  if (name === "page_scroll") {
    const tabId = requireTabId(args);
    const direction = args.direction;
    if (direction !== "up" && direction !== "down") {
      throw new Error('direction は "up" または "down" で指定してください');
    }
    const amountArg = args.amount === undefined ? 600 : args.amount;
    if (typeof amountArg !== "number" || !Number.isInteger(amountArg) || amountArg < 1 || amountArg > 10000) {
      throw new Error("amount は1〜10000の整数で指定してください");
    }
    return { tool: "page_scroll", tabId, direction, amount: amountArg };
  }

  if (name === "page_key") {
    const allowed = new Set(["tabId", "key", "times"]);
    for (const key of Object.keys(args)) {
      if (!allowed.has(key)) throw new Error(`page_key: modifier・browser reserved shortcut・未知の引数は受付けません: ${key}`);
    }
    const tabId = requireTabId(args);
    const key = args.key;
    if (!isPageKey(key)) throw new Error("page_key: key は固定13語彙で指定してください（F5等のbrowser reserved shortcutは不可）");
    const timesArg = args.times === undefined ? 1 : args.times;
    if (typeof timesArg !== "number" || !Number.isInteger(timesArg) || timesArg < 1 || timesArg > 20) {
      throw new Error("page_key: times は1〜20の整数で指定してください");
    }
    return { tool: "page_key", tabId, key, times: timesArg };
  }

  throw new Error(`未知のツールです: ${name}`);
};

