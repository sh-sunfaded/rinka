/**
 * rinka native-host/src/tools.ts: MCP工具の実行と公開API。
 * 定義・validation・共有helperを分離し、従来のimport先はここで再exportする。
 */

import { requireCapability, requireStorageArea } from "./capabilities.ts";
import { addMacro, deleteMacro, listMacros, loadMacro, showMacro, validateMacroName } from "./macros.ts";
import { isFillFieldResult, isMacroStep, isRecord, isTabInfo } from "./types.ts";
import type { Backend, BackendMode, MacroExpect, MacroResponseTruncation, MacroStep } from "./types.ts";
import type { Config } from "./config.ts";
import type { Audit } from "./audit.ts";
import { TOOL_NAMES, MACRO_MANAGEMENT_TOOLS, MACRO_ADMIN_TOOLS, MACRO_MAX_RESPONSE_BYTES, WRITE_GUIDE, MACRO_ADMIN_GUIDE, TOOLS, isKnownTool, isWriteTool } from "./tool-definitions.ts";
import type { ToolDef } from "./tool-definitions.ts";
import { validateToolArgs } from "./tool-validation.ts";
import type { ValidatedTool } from "./tool-validation.ts";
import { truncateBytes, pageWindowText, pageMetadata, wrapUntrusted, jsonContent, isSelectStringCut, requireExactArgs } from "./tool-helpers.ts";

export { TOOLS, isKnownTool, isWriteTool } from "./tool-definitions.ts";
export type { ToolDef } from "./tool-definitions.ts";
export { validateToolArgs } from "./tool-validation.ts";
export type { ValidatedTool } from "./tool-validation.ts";
export { wrapUntrusted } from "./tool-helpers.ts";

export type ToolDeps = {
  config: Config;
  audit: Audit;
  backend: Backend;
  /** マクロ予算の経過時計（ミリ秒・注入）。src内で時刻の直参照はしない（決定性規約）。 */
  now: () => number;
};


/** 書込みツールの二次ガード: host側で最新modeを見てREADなら案内付き拒否（仕様書§3）。 */
const requireWriteMode = (deps: ToolDeps): void => {
  const mode: BackendMode = deps.backend.getMode();
  if (mode !== "write") {
    throw new Error(WRITE_GUIDE);
  }
};

/** C7: browser対象が無いlocal管理へ、WRITEとは別の明示的なlocal opt-inを必須にする。 */
const requireMacroAdmin = (deps: ToolDeps): void => {
  if (deps.config.macroAdmin !== true) {
    throw new Error(MACRO_ADMIN_GUIDE);
  }
};


// ============================================================
// v3 実行半分: 検査済みの実行計画を backend へ撃ち、監査に書く（mode検査は callTool の先頭）。
// ============================================================

const execTool = async (v: ValidatedTool, deps: ToolDeps): Promise<Record<string, unknown>> => {
  if (v.tool === "list_tabs") {
    deps.audit.record("list_tabs", {});
    const { tabs } = await deps.backend.listTabs();
    return { tabs };
  }

  if (v.tool === "read_tab") {
    deps.audit.record("read_tab", { tabId: v.tabId });
    const r = await deps.backend.readTab(v.tabId, v.page);
    // 仕様会議第4回・会議決定1: scripting拒否時のfetchフォールバック経由の印（無印=scripting）
    const prefix = r.via === "fetch" ? "[fetch経由: scriptingが拒否されたため拡張fetchで取得]\n" : "";
    // C11: code-point windowへ切り、バイト上限（印の分を除く）の唯一の強制点で最終防衛する
    const paged = pageWindowText(r.text, r.page, v.page);
    const budget = Math.max(0, deps.config.readMaxBytes - Buffer.byteLength(prefix, "utf8"));
    const text = truncateBytes(paged.windowText, budget);
    // 印自体が上限を超える縮退した設定でも、旧経路と同じく全体をバイト上限内に収める
    const content = truncateBytes(prefix + text, deps.config.readMaxBytes);
    return { tab: r.tab, content: wrapUntrusted(content), ...pageMetadata(paged, text, v.page) };
  }

  if (v.tool === "screenshot") {
    deps.audit.record("screenshot", { tabId: v.tabId });
    const r = await deps.backend.screenshot(v.tabId);
    if (Buffer.byteLength(r.base64, "ascii") > deps.config.screenshotMaxBytes) {
      throw new Error(`スクリーンショットが上限を超えています（${r.base64.length}文字 > 上限 ${deps.config.screenshotMaxBytes}）。上限を上げるかページを縮小してください`);
    }
    return { tab: r.tab, pngBase64: r.base64 };
  }

  if (v.tool === "search_history") {
    deps.audit.record("search_history", { query: v.query, limit: v.limit });
    const rows = await deps.backend.searchHistory(v.query, Math.min(v.limit, deps.config.historyMaxRows));
    return { rows };
  }

  if (v.tool === "select_options") {
    deps.audit.record("select_options", { tabId: v.tabId, selector: v.selector });
    const r = await deps.backend.selectOptions(v.tabId, v.selector);
    const content = jsonContent("select一覧", r.selects, deps.config.readMaxBytes);
    const selectedValues = r.selects.flatMap((select) => select.options.filter((option) => option.selected).map((option) => option.value));
    const selectedTexts = r.selects.flatMap((select) => select.options.filter((option) => option.selected).map((option) => option.text));
    const stringTruncated = r.selects.some((select) => select.options.some((option) => isSelectStringCut(option.value) || isSelectStringCut(option.text)));
    const aggregates = {
      selectedValues,
      selectedTexts,
      optionCount: r.selects.reduce((total, select) => total + select.optionCount, 0),
      // 8件ちょうども「更に存在する可能性」を否定できないので、保守的にtruncatedへ倒す。60字cutも完全一致の証拠から外す。
      selectionTruncated: r.selects.length >= 8 || stringTruncated || r.selects.some((select) => select.optionCount > select.options.length),
    };
    const contentBytes = Buffer.byteLength(JSON.stringify(r.selects), "utf8");
    const aggregateBytes = Buffer.byteLength(JSON.stringify(aggregates), "utf8");
    if (contentBytes + aggregateBytes > deps.config.readMaxBytes) {
      throw new Error(`select一覧と集約が上限を超えています（${contentBytes + aggregateBytes}バイト > 上限 ${deps.config.readMaxBytes}）。セレクタを絞り込むか上限（RINKA_READ_MAX_BYTES）を上げてください`);
    }
    return { tab: r.tab, content, ...aggregates };
  }

  if (v.tool === "page_probe") {
    deps.audit.record("page_probe", { tabId: v.tabId, selector: v.selector, limit: v.limit });
    const r = await deps.backend.pageProbe(v.tabId, v.selector, v.limit);
    return { tab: r.tab, content: jsonContent("要素一覧", { total: r.total, elements: r.elements }, deps.config.readMaxBytes) };
  }

  if (v.tool === "table_read") {
    deps.audit.record("table_read", { tabId: v.tabId, selector: v.selector, limit: v.limit });
    const r = await deps.backend.tableRead(v.tabId, v.selector, v.limit);
    return { tab: r.tab, content: jsonContent("表一覧", r.tables, deps.config.readMaxBytes) };
  }

  if (v.tool === "wait_tab") {
    deps.audit.record("wait_tab", { tabId: v.tabId, urlContains: v.urlContains, textContains: v.textContains, timeoutSec: v.timeoutSec });
    const r = await deps.backend.waitTab(v.tabId, v.urlContains, v.textContains, v.timeoutSec);
    return { tab: r.tab, matched: r.matched, elapsedMs: r.elapsedMs };
  }

  if (v.tool === "fetch_url") {
    // 監査: 家規5のfetch_url版。ヘッダー値（Bearer等）は絶対に書かない（名前とバイト長のみ）
    deps.audit.record("fetch_url", { url: v.url, method: v.method, headerNames: v.headers.map((h) => h.name), headerValueLengths: v.headers.map((h) => Buffer.byteLength(h.value, "utf8")) });
    const r = await deps.backend.fetchUrl(v.url, v.method, v.headers, v.page);
    // 応答本文はページ由来と同じく信頼しないデータ（wrapUntrusted）。バイト上限の唯一の強制点
    const paged = pageWindowText(r.body, r.page, v.page);
    const body = truncateBytes(paged.windowText, deps.config.readMaxBytes);
    return { url: v.url, status: r.status, ok: r.ok, contentType: r.contentType, body: wrapUntrusted(body), ...pageMetadata(paged, body, v.page) };
  }

  if (v.tool === "fetch_page") {
    // C2: 同意検査はcallToolがbackend/監査より前で行う。本文・cookie値は監査へ渡さない。
    deps.audit.record("fetch_page", { tabId: v.tabId, url: v.url, method: v.method });
    const r = await deps.backend.fetchPage(v.tabId, v.url, v.method, v.page);
    const paged = pageWindowText(r.body, r.page, v.page);
    const body = truncateBytes(paged.windowText, deps.config.readMaxBytes);
    return {
      tab: r.tab,
      url: r.url,
      method: r.method,
      responseUrl: r.responseUrl,
      status: r.status,
      ok: r.ok,
      contentType: r.contentType,
      body: wrapUntrusted(body),
      ...pageMetadata(paged, body, v.page),
    };
  }

  if (v.tool === "read_storage") {
    // C3/C4/C5: 監査はtabId・key・areaとindexeddbのdatabase/storeだけ。値は絶対に書かない。MCP応答shapeは既存のまま維持する。
    deps.audit.record("read_storage", {
      tabId: v.tabId,
      key: v.key,
      area: v.area,
      ...(v.area === "indexeddb" ? { database: v.database, store: v.store } : {}),
    });
    const r = await deps.backend.readStorage(v.tabId, v.key, v.area, v.database, v.store, v.page);
    // 値はページ由来と同じくuntrustedデータ（wrapUntrusted）。バイト上限の唯一の強制点。exists=falseならvalueはnull
    const paged = pageWindowText(r.value ?? "", r.page, v.page);
    const value = truncateBytes(paged.windowText, deps.config.readMaxBytes);
    // truncatedは旧shapeとの互換のため常に残し、nextOffsetは明示pagingまたは超過時だけ付ける
    const metadata = pageMetadata(paged, value, v.page);
    const pagingTruncated = metadata.truncated === true;
    return {
      tab: r.tab,
      key: v.key,
      exists: r.exists,
      truncated: r.truncated || pagingTruncated,
      ...(v.page.explicit || pagingTruncated ? { nextOffset: metadata.nextOffset ?? null } : {}),
      value: r.exists ? wrapUntrusted(value) : null,
    };
  }

  // ---- C7 local macro READ: browser backend・対象tabへは触らない ----
  if (v.tool === "macro_list") {
    deps.audit.record("macro_list", {});
    const macros = await listMacros(deps.config.macrosPath);
    return { macros };
  }

  if (v.tool === "macro_show") {
    deps.audit.record("macro_show", { name: v.name });
    const macro = await showMacro(deps.config.macrosPath, v.name, false);
    return { macro };
  }

  // ---- v2 書込み（backend → 監査[実行前URL・write]） ----

  if (v.tool === "open_tab") {
    const r = await deps.backend.openTab(v.url, v.active);
    deps.audit.record("open_tab", { url: v.url }, { write: true, url: r.tab.url });
    return { tab: r.tab };
  }

  if (v.tool === "close_tab") {
    const r = await deps.backend.closeTab(v.tabId);
    deps.audit.record("close_tab", { tabId: v.tabId }, { write: true, url: r.tab.url }); // r.tab = 実行前採取
    return { tab: r.tab };
  }

  if (v.tool === "activate_tab") {
    const r = await deps.backend.activateTab(v.tabId);
    deps.audit.record("activate_tab", { tabId: v.tabId }, { write: true, url: r.tab.url });
    return { tab: r.tab };
  }

  if (v.tool === "navigate_tab") {
    const r = await deps.backend.navigateTab(v.tabId, v.url);
    deps.audit.record("navigate_tab", { tabId: v.tabId, url: v.url }, { write: true, url: r.tab.url }); // 遷移前URL
    return { tab: r.tab, tabAfter: r.tabAfter, navigation: r.navigation };
  }

  if (v.tool === "reload_tab") {
    const r = await deps.backend.reloadTab(v.tabId, v.bypassCache);
    deps.audit.record("reload_tab", { tabId: v.tabId, bypassCache: v.bypassCache }, { write: true, url: r.tab.url });
    return { tab: r.tab, tabAfter: r.tabAfter, navigation: r.navigation };
  }

  if (v.tool === "go_back" || v.tool === "go_forward") {
    const r = await deps.backend.goTab(v.tabId, v.tool === "go_back" ? "back" : "forward");
    deps.audit.record(v.tool, { tabId: v.tabId }, { write: true, url: r.tab.url });
    return { tab: r.tab, tabAfter: r.tabAfter, navigation: r.navigation };
  }

  if (v.tool === "page_click") {
    const r = await deps.backend.pageClick(v.tabId, v.target);
    deps.audit.record("page_click", { tabId: v.tabId, ...v.target }, { write: true, url: r.tab.url });
    return { tab: r.tab, tabAfter: r.tabAfter, navigation: r.navigation, element: r.element };
  }

  if (v.tool === "page_fill") {
    const sudo = { fill: deps.config.sudoFill, urls: deps.config.sudoFillUrls };
    const r = await deps.backend.pageFill(v.tabId, v.fields, sudo);
    // 監査: 値そのものは絶対に書かない（家規5）。長さの配列のみ（auditはプリミティ配列のみ通す）
    deps.audit.record("page_fill", { tabId: v.tabId, fieldCount: v.fields.length, valueLengths: v.fields.map((f) => Buffer.byteLength(f.value, "utf8")) }, { write: true, url: r.tab.url });
    return { tab: r.tab, tabAfter: r.tabAfter, navigation: r.navigation, fields: r.fields };
  }

  if (v.tool === "page_scroll") {
    const r = await deps.backend.pageScroll(v.tabId, v.direction, v.amount);
    deps.audit.record("page_scroll", { tabId: v.tabId, direction: v.direction, amount: v.amount }, { write: true, url: r.tab.url });
    return { tab: r.tab, tabAfter: r.tabAfter, navigation: r.navigation, scrollY: r.scrollY };
  }

  if (v.tool === "page_key") {
    const r = await deps.backend.pageKey(v.tabId, v.key, v.times);
    deps.audit.record("page_key", { tabId: v.tabId, key: v.key, times: v.times }, { write: true, url: r.tab.url });
    return { tab: r.tab, tabAfter: r.tabAfter, navigation: r.navigation, key: r.key, times: r.times };
  }

  // ---- C7 local macro WRITE: step本文とbrowser URLを監査へ渡さない ----
  if (v.tool === "macro_add") {
    const summary = await addMacro(deps.config.macrosPath, v.name, v.steps);
    deps.audit.record("macro_add", { name: summary.name, stepCount: summary.stepCount }, { write: true });
    return { ...summary };
  }

  if (v.tool === "macro_delete") {
    await deleteMacro(deps.config.macrosPath, v.name);
    deps.audit.record("macro_delete", { name: v.name }, { write: true });
    return { deleted: v.name };
  }

  throw new Error(`未知のツールです: ${v.tool}`);
};

// ============================================================
// v3 マクロ（run_macro・仕様会議第1回 2026-11-27採決）
// ============================================================

const MACRO_MAX_STEPS = 20;
const MACRO_LABEL_RE = /^[A-Za-z][A-Za-z0-9_]{0,15}$/;
/** マクロのcallに書けるのは既存22工具のみ。run_macroの再帰とC7管理4工具は静的拒否。 */
const MACRO_STEP_TOOLS: ReadonlySet<string> = new Set(
  [...TOOL_NAMES].filter((name) => name !== "run_macro" && !MACRO_MANAGEMENT_TOOLS.has(name)),
);
/** tabId を取る工具（マクロでは tab ラベルでの参照が必須。tabId直指定は静的拒否）。 */
const MACRO_TAB_TOOLS: ReadonlySet<string> = new Set([
  "read_tab",
  "screenshot",
  "select_options",
  "read_storage",
  "page_probe",
  "table_read",
  "wait_tab",
  "fetch_page",
  "close_tab",
  "activate_tab",
  "navigate_tab",
  "reload_tab",
  "go_back",
  "go_forward",
  "page_click",
  "page_fill",
  "page_scroll",
  "page_key",
]);
/** C10: expectを付けられる工具。操作系のURL期待値はcommittedなtabAfterだけを照合する。 */
const MACRO_EXPECT_TOOLS: ReadonlySet<string> = new Set([
  "read_tab", "select_options", "navigate_tab", "reload_tab", "go_back", "go_forward",
  "page_click", "page_fill", "page_scroll", "page_key",
]);
const MACRO_TRANSITION_TOOLS: ReadonlySet<string> = new Set([
  "navigate_tab", "reload_tab", "go_back", "go_forward", "page_click", "page_fill", "page_scroll", "page_key",
]);

/** expectの語彙検査（キャリア別。受付時に静的に断つ）。 */
const expectKeysOk = (call: string, expect: Record<string, unknown>): void => {
  if (!MACRO_EXPECT_TOOLS.has(call)) {
    throw new Error(`expect は read_tab（urlContains/text）または page_fill（valueLengths）に加え、C10のselect/操作系でも指定できます（実測: ${call}）`);
  }
  const keys = Object.keys(expect);
  if (keys.length === 0) {
    throw new Error("expect には urlContains / text / valueLengths / selectedValues / selectedTexts / optionCount のいずれかを指定してください");
  }
  for (const key of keys) {
    if (call === "read_tab" && (key === "urlContains" || key === "text")) continue;
    if (call === "select_options" && (key === "selectedValues" || key === "selectedTexts" || key === "optionCount")) continue;
    if (call === "page_fill" && key === "valueLengths") continue;
    if (MACRO_TRANSITION_TOOLS.has(call) && key === "urlContains") continue;
    throw new Error(`expect の語彙は urlContains / text / valueLengths / selectedValues / selectedTexts / optionCount です（実測: ${key}）`);
  }
  for (const [key, val] of Object.entries(expect)) {
    if (key === "valueLengths") {
      if (!Array.isArray(val) || val.length < 1 || val.length > 20 || !val.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0)) {
        throw new Error("valueLengths は0以上の整数の配列（1〜20件）で指定してください");
      }
    } else if (key === "selectedValues" || key === "selectedTexts") {
      if (!Array.isArray(val) || val.length > 400 || !val.every((value) => typeof value === "string" && value.length <= 2000)) {
        throw new Error(`${key} は0〜400件・各2000字以下の文字列配列で指定してください`);
      }
    } else if (key === "optionCount") {
      if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) {
        throw new Error("optionCount は0以上の安全な整数で指定してください");
      }
    } else if (typeof val !== "string" || val.length === 0 || val.length > 2000) {
      throw new Error(`${key} は1〜2000字の文字列で指定してください`);
    }
  }
};

/**
 * ステップ配列の静的検査（受付時に全体を確定する。実行・監査はまだ触らない）。
 * ラベルは open_tab が束縛（再利用不可）・close_tab が解除。参照は常に束縛済みラベルに限る。
 */
const parseMacro = (rawSteps: unknown, config: Config): MacroStep[] => {
  if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > MACRO_MAX_STEPS) {
    throw new Error(`steps は1〜${MACRO_MAX_STEPS}件の配列で指定してください`);
  }
  const steps: MacroStep[] = [];
  const boundEver = new Set<string>();
  const live = new Set<string>();
  rawSteps.forEach((raw, i) => {
    if (!isMacroStep(raw)) {
      throw new Error(`steps[${i}] の形が不正です（{call, args, tab?, expect?} で指定してください）`);
    }
    const where = `steps[${i}]`;
    if (!MACRO_STEP_TOOLS.has(raw.call)) {
      throw new Error(`${where} の call は既存22工具のみ指定できます（実測: ${raw.call}。run_macro は再帰指定できません。macro管理4工具も指定できません）`);
    }
    if (raw.args.tabId !== undefined) {
      throw new Error(`${where} の args に tabId は指定できません（tab ラベルで参照してください）`);
    }
    if (raw.call === "open_tab") {
      if (raw.tab === undefined) {
        throw new Error(`${where} の open_tab には tab（これから束縛する新規ラベル）が必要です`);
      }
      if (!MACRO_LABEL_RE.test(raw.tab)) {
        throw new Error(`${where} の tab ラベルは英字で始まる1〜16字の英数字/アンダースコアにしてください（実測: ${raw.tab}）`);
      }
      if (boundEver.has(raw.tab)) {
        throw new Error(`${where} の tab ラベル ${raw.tab} は既に使われています（再利用不可）`);
      }
      boundEver.add(raw.tab);
      live.add(raw.tab);
    } else if (MACRO_TAB_TOOLS.has(raw.call)) {
      if (raw.tab === undefined) {
        throw new Error(`${where} の ${raw.call} には tab（参照ラベル）が必要です`);
      }
      if (!live.has(raw.tab)) {
        throw new Error(`${where} は未束縛またはclose済みのラベルを参照しています: ${raw.tab}`);
      }
      if (raw.call === "close_tab") live.delete(raw.tab);
    } else if (raw.tab !== undefined) {
      throw new Error(`${where} の ${raw.call} は tab を取りません`);
    }
    if (raw.expect !== undefined) {
      expectKeysOk(raw.call, isRecord(raw.expect) ? raw.expect : {});
    }
    // 各ステップ引数の既存規則検査（文言は各工具と同一。tabIdは実行時にラベル解決で注入するため、
    // 静的検査では枠としての整数だけを立てて通す。実値の検査は実行時に callTool が改めて行う）
    validateToolArgs(raw.call, MACRO_TAB_TOOLS.has(raw.call) ? { ...raw.args, tabId: 0 } : raw.args, config);
    steps.push(raw);
  });
  return steps;
};

/** 順序まで完全一致する文字列配列。応答形が不正ならfalse=fail-closed。 */
const exactStringArray = (value: unknown, expected: string[]): boolean =>
  Array.isArray(value) && value.length === expected.length && value.every((entry, index) => typeof entry === "string" && entry === expected[index]);

/** 遷移URLはcommittedなtabAfterだけを信頼する。pending/unknown/null/不正形はすべて不一致。 */
const transitionExpectMet = (expect: MacroExpect, result: Record<string, unknown>): boolean => {
  if (expect.urlContains === undefined) return true;
  if (result.navigation !== "committed" || !isTabInfo(result.tabAfter)) return false;
  return result.tabAfter.url.includes(expect.urlContains);
};

/** expectの照合（当該ステップの結果欄のみ・応答形が不正ならfalse=fail-closed）。 */
const expectMet = (call: string, expect: MacroExpect, result: Record<string, unknown>): boolean => {
  if (call === "read_tab") {
    const tab = result.tab;
    const content = result.content;
    if (!isTabInfo(tab) || typeof content !== "string") return false;
    if (expect.urlContains !== undefined && !tab.url.includes(expect.urlContains)) return false;
    if (expect.text !== undefined && !content.includes(expect.text)) return false;
    return true;
  }
  if (call === "select_options") {
    if (result.selectionTruncated !== false || !Array.isArray(result.selectedValues) || !Array.isArray(result.selectedTexts) || typeof result.optionCount !== "number") return false;
    if (expect.selectedValues !== undefined && !exactStringArray(result.selectedValues, expect.selectedValues)) return false;
    if (expect.selectedTexts !== undefined && !exactStringArray(result.selectedTexts, expect.selectedTexts)) return false;
    if (expect.optionCount !== undefined && result.optionCount !== expect.optionCount) return false;
    return true;
  }
  if (call === "page_fill") {
    if (expect.valueLengths !== undefined) {
      const fields = result.fields;
      if (!Array.isArray(fields) || fields.length !== expect.valueLengths.length) return false;
      for (let i = 0; i < fields.length; i += 1) {
        const field = fields[i];
        if (!isFillFieldResult(field) || field.valueLength !== expect.valueLengths[i]) return false;
      }
    }
    return transitionExpectMet(expect, result);
  }
  if (MACRO_TRANSITION_TOOLS.has(call)) return transitionExpectMet(expect, result);
  return false;
};

const macroResponseBytes = (value: Record<string, unknown>): number => Buffer.byteLength(JSON.stringify(value), "utf8");

const macroTruncation = (
  completedSteps: number,
  omittedSteps: number,
  totalSteps: number,
  maxResponseBytes: number,
  tabsOmitted: boolean,
): MacroResponseTruncation => ({
  truncated: true,
  completedSteps,
  omittedSteps,
  totalSteps,
  maxResponseBytes,
  ...(tabsOmitted ? { tabsOmitted: true } : {}),
});

/** 呼び出し側の値は環境cap以下に限定する。未指定時に限り環境capを使う。 */
const parseMacroResponseCap = (raw: unknown, environmentCap: number | null): number | null => {
  if (raw === undefined) return environmentCap;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MACRO_MAX_RESPONSE_BYTES) {
    throw new Error(`run_macro: maxResponseBytes は1〜${MACRO_MAX_RESPONSE_BYTES}の整数で指定してください`);
  }
  if (environmentCap !== null && raw > environmentCap) {
    throw new Error(`run_macro: maxResponseBytes は環境cap ${environmentCap} 以下で指定してください（実測: ${raw}）`);
  }
  return raw;
};

/** truncation metadataだけを残す最悪長を事前計算し、副作用後に上限へ収まらない受付を断つ。 */
const assertMacroResponseFeasible = (dryRun: boolean, stepCount: number, cap: number | null): void => {
  if (cap === null) return;
  const shell = (base: Record<string, unknown>, tabsOmitted: boolean): Record<string, unknown> => ({
    ...base,
    steps: [],
    ...macroTruncation(stepCount, stepCount, stepCount, cap, tabsOmitted),
  });
  const shells = dryRun
    ? [shell({ dryRun: true, ok: true }, false)]
    : [
        shell({ dryRun: false, ok: true }, true),
        shell({ dryRun: false, ok: false, stoppedReason: "budgetExceeded", failedStep: stepCount }, true),
      ];
  const requiredBytes = Math.max(...shells.map((value) => macroResponseBytes(value)));
  if (requiredBytes > cap) {
    throw new Error(`run_macro: maxResponseBytes が小さすぎます（truncation metadataだけでも${requiredBytes}バイト必要です）`);
  }
};

/** 集約後のresponseだけを制限する。実行cancelではなく、省略したstepの副作用は巻き戻さない。 */
const limitMacroResponse = (result: Record<string, unknown>, cap: number | null): Record<string, unknown> => {
  if (cap === null || macroResponseBytes(result) <= cap) return result;
  if (!Array.isArray(result.steps)) {
    throw new Error("rinka: fail-closed（run_macro応答のstepsが配列ではありません）");
  }
  const allSteps = result.steps;
  const totalSteps = allSteps.length;
  const hadTabs = Object.prototype.hasOwnProperty.call(result, "tabs");
  const base = { ...result };
  if (hadTabs) delete base.tabs;

  // まずtabsだけを落とす。収まらなければstep reportを末尾から1件ずつ落とし、最長prefixを保つ。
  for (let completedSteps = totalSteps; completedSteps >= 0; completedSteps -= 1) {
    const candidate = {
      ...base,
      steps: allSteps.slice(0, completedSteps),
      ...macroTruncation(completedSteps, totalSteps - completedSteps, totalSteps, cap, hadTabs),
    };
    if (macroResponseBytes(candidate) <= cap) return candidate;
  }
  throw new Error("rinka: fail-closed（run_macro応答を上限内へ省略できません）");
};

/** run_macro の本体（callTool からのみ呼ばれる。受付→静的検査→監査1行→dryRunなら検査報告→実行ループ）。 */
const runMacro = async (args: Record<string, unknown>, deps: ToolDeps): Promise<Record<string, unknown>> => {
  requireExactArgs("run_macro", args, ["name", "macro", "dryRun", "steps", "maxResponseBytes"], []);
  const hasSteps = Object.prototype.hasOwnProperty.call(args, "steps");
  const hasMacro = Object.prototype.hasOwnProperty.call(args, "macro");
  if (hasSteps === hasMacro) {
    throw new Error("run_macro: steps と macro はどちらか一方だけを指定してください");
  }
  const nameArg = args.name;
  let macroName: string | null = null;
  if (nameArg !== undefined) {
    if (typeof nameArg !== "string" || nameArg.length === 0 || nameArg.length > 200) {
      throw new Error("name は1〜200字の文字列で指定してください");
    }
    macroName = nameArg;
  }
  const dryRunArg = args.dryRun === undefined ? true : args.dryRun;
  if (typeof dryRunArg !== "boolean") {
    throw new Error("dryRun は true/false で指定してください（既定true=静的検査のみ）");
  }
  let steps: MacroStep[];
  if (hasMacro) {
    const savedName = validateMacroName(args.macro);
    const saved = await loadMacro(deps.config.macrosPath, savedName);
    steps = parseMacro(saved.steps, deps.config);
    macroName = savedName;
  } else {
    steps = parseMacro(args.steps, deps.config);
  }
  const maxResponseBytes = parseMacroResponseCap(args.maxResponseBytes, deps.config.macroMaxResponseBytes);
  assertMacroResponseFeasible(dryRunArg, steps.length, maxResponseBytes);

  // 受付監査1行（家規5: 名前・ステップ数・dryRunのみ。本文もURLも保存値も書かない）
  deps.audit.record("run_macro", { name: macroName ?? "", steps: steps.length, dryRun: dryRunArg ? 1 : 0 });

  if (dryRunArg) {
    return limitMacroResponse({
      dryRun: true,
      ok: true,
      steps: steps.map((s) => ({ call: s.call, tab: s.tab ?? null, ok: true })),
    }, maxResponseBytes);
  }

  // ---- 実行（予算はマクロ全体で1本。modeガード・対象ガード・監査はステップ毎に callTool 内で作動） ----
  const startedAt = deps.now();
  const budgetMs = deps.config.macroBudgetSec * 1000;
  const labels = new Map<string, number>();
  const report: Record<string, unknown>[] = [];
  for (const s of steps) {
    if (deps.now() - startedAt > budgetMs) {
      return limitMacroResponse({ dryRun: false, ok: false, stoppedReason: "budgetExceeded", failedStep: report.length, steps: report }, maxResponseBytes);
    }
    const execArgs: Record<string, unknown> = { ...s.args };
    if (s.tab !== undefined && s.call !== "open_tab") {
      const tabId = labels.get(s.tab);
      if (tabId === undefined) {
        throw new Error(`rinka: fail-closed（ラベル ${s.tab} の実行時解決に失敗しました）`);
      }
      execArgs.tabId = tabId;
    }
    let result: Record<string, unknown>;
    try {
      result = await callTool(s.call, execArgs, deps);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      report.push({ call: s.call, ok: false, error: message });
      return limitMacroResponse({ dryRun: false, ok: false, stoppedReason: "stepFailed", failedStep: report.length - 1, steps: report }, maxResponseBytes);
    }
    if (s.call === "open_tab" && s.tab !== undefined) {
      const tab = result.tab;
      if (!isTabInfo(tab)) {
        throw new Error("rinka: fail-closed（open_tab の応答形が不正です）");
      }
      labels.set(s.tab, tab.tabId);
    }
    if (s.call === "close_tab" && s.tab !== undefined) {
      labels.delete(s.tab);
    }
    if (s.expect !== undefined) {
      const met = expectMet(s.call, s.expect, result);
      report.push({ call: s.call, ok: met, expectMet: met, result });
      if (!met) {
        return limitMacroResponse({ dryRun: false, ok: false, stoppedReason: "expectUnmet", failedStep: report.length - 1, steps: report }, maxResponseBytes);
      }
    } else {
      report.push({ call: s.call, ok: true, result });
    }
  }
  // 末尾に自動 list_tabs（応答が操作前スナップショットである既知限界への整合照会）
  const finalTabs = await callTool("list_tabs", {}, deps);
  return limitMacroResponse({ dryRun: false, ok: true, steps: report, tabs: finalTabs.tabs }, maxResponseBytes);
};

/** B2/C3/C4/C5: 検証済み引数だけを見て、backend呼出し前にoptional・area consentを強制する。値は読まない。 */
const requireToolCapabilities = (name: string, args: Record<string, unknown>, deps: ToolDeps): void => {
  if (name === "read_storage") {
    const area = args.area;
    if (area !== "local" && area !== "session" && area !== "cookie" && area !== "indexeddb") throw new Error("read_storage: area が不正です");
    requireStorageArea(deps.backend, area);
  }
  if (name === "fetch_page") {
    // ページprincipalでもcookie等のauthentication infoを送るため、工具全体を既定OFFにする。
    requireCapability(deps.backend, "authenticationInfo");
  }
  if (name === "fetch_url") {
    const headers = args.headers;
    if (Array.isArray(headers) && headers.some((header) =>
      isRecord(header) && typeof header.name === "string" && header.name.toLowerCase() === "authorization"
    )) {
      requireCapability(deps.backend, "authenticationInfo");
    }
  }
  if (name === "page_fill") {
    // selectorからpassword欄をhostが確実に判定できないため、fill全体をpersonal infoの同意対象にする。
    requireCapability(deps.backend, "personallyIdentifyingInfo");
    // sudo hostではpassword fillが有効な構成なので、auth同意もfill全体へ要求する（fail-closed）。
    if (deps.config.sudoFill) requireCapability(deps.backend, "authenticationInfo");
  }
};

export const callTool = async (name: string, rawArgs: unknown, deps: ToolDeps): Promise<Record<string, unknown>> => {
  const args = isRecord(rawArgs) ? rawArgs : {};
  if (name === "run_macro") {
    return runMacro(args, deps);
  }
  if (!TOOL_NAMES.has(name)) {
    throw new Error(`未知のツールです: ${name}`);
  }
  if (isWriteTool(name)) {
    requireWriteMode(deps);
    if (MACRO_ADMIN_TOOLS.has(name)) requireMacroAdmin(deps);
  }
  const validated = validateToolArgs(name, args, deps.config);
  requireToolCapabilities(name, validated, deps);
  return execTool(validated, deps);
};
