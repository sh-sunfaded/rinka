/**
 * rinka native-host/src/backend.ts — AddonBackend（Native Messaging port上の相手）。
 *
 * host→addon: {t:"req", id, cmd, args} / {t:"cfg", writeTimeoutSec}
 * addon→host: {t:"resp", id, ok:bool, result|error, errorCode?, rawCause?} / {t:"mode", v:"read"|"write"}
 *             / {t:"capabilities", dataCollection:[...]}（B2。初期値は空でfail-closed）
 * - 家規: 要求は15秒で打ち切る（MCP応答を無限吊りにしない）
 * - 家規: 応答の形が不正なら fail-closed（寛容に解釈しない）
 * - 大容量（screenshot）も1メッセージで流す。32MBフレーム上限（native.ts）が防衛になる
 * - v2: mode を追跡（host側modeガードの二次用。一次はaddon側）。書込みcmd 10本。
 * - 構文規約: クラス不使用。可変状態（pending・mode）はclosureの中に閉じる。
 *   応答欄は as断言でなく形状ガード（types.ts）で絞り込み、不正ならfail-closedで落とす。
 */

import { fromAddonError, makeError } from "./errors.ts";
import { normalizeCapabilities, normalizeStorageAreas } from "./capabilities.ts";
import { isFillFieldResult, isHistoryRow, isOperationNavigation, isProbeElement, isRecord, isSelectInfo, isTabInfo, isTableInfo, requireAddonPage } from "./types.ts";
import type { AddonPage, Backend, BackendMode, DataCollectionCapability, FetchPageResult, FetchUrlResult, FillField, FillFieldResult, HistoryRow, HttpHeader, OperationNavigation, PageClickResult, PageFillResult, PageKey, PageKeyResult, PageRequest, PageScrollResult, ProbeElement, SelectInfo, StorageArea, StorageValue, TabInfo, TableInfo } from "./types.ts";

export const BACKEND_CALL_TIMEOUT_MS = 15000;

/** C2のorigin照合。絶対http(s)・userinfoなしだけを受理し、解釈不能はnullへ倒す。 */
const pageRequestOrigin = (raw: unknown): string | null => {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "" || url.password !== "") return null;
    return url.origin;
  } catch {
    return null;
  }
};

type Pending = {
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** Backend操作に加えて、index.tsがフレーム解釈後に渡す onMessage だけを公開する。 */
export type AddonBackend = Backend & { onMessage: (o: unknown) => void };

export const createAddonBackend = (send: (o: Record<string, unknown>) => void): AddonBackend => {
  let idSeq = 0;
  let mode: BackendMode = "read"; // addon の {t:"mode"} 通知で追従（初期はread）
  let dataCollection: DataCollectionCapability[] = []; // consent通知が届くまで空＝全optional機能を拒否
  let storageAreas: StorageArea[] = []; // C3/C4/C5: area通知が届くまで空＝全area拒否
  const pending = new Map<number, Pending>();

  const call = (cmd: string, args: Record<string, unknown>, failClosed: string): Promise<Record<string, unknown>> => {
    const id = ++idSeq;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(makeError("NATIVE_HOST_UNAVAILABLE", failClosed));
      }, BACKEND_CALL_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      try {
        send({ t: "req", id, cmd, args });
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(makeError("NATIVE_HOST_UNAVAILABLE", `rinka: アドオンへの送信に失敗: ${e instanceof Error ? e.message : String(e)}`));
      }
    });
  };

  /** 取得系の共通検査: 応答はrecordであること（それ以外はfail-closed）。 */
  const callRecord = (cmd: string, args: Record<string, unknown>, failClosed: string): Promise<Record<string, unknown>> =>
    call(cmd, args, failClosed).then((r) => {
      if (!isRecord(r)) throw new Error(failClosed);
      return r;
    });

  /** C11: paging省略のdirect callは旧argsのまま。新hostだけoffset/limitを送る。 */
  const pagingFields = (page: PageRequest | undefined): Record<string, unknown> =>
    page === undefined ? {} : { offset: page.offset, limit: page.limit };

  /** metadataなしは旧addon/mockへのhost側fallbackを許し、ありならwindowまで厳格に照合する。 */
  const addonPage = (r: Record<string, unknown>, page: PageRequest | undefined, text: string): AddonPage | undefined => {
    const present = Object.prototype.hasOwnProperty.call(r, "page");
    if (page === undefined) {
      if (present) throw new Error("rinka: fail-closed（paging要求のない応答にpage metadataがあります）");
      return undefined;
    }
    return present ? requireAddonPage(r.page, page, text) : undefined;
  };

  /** C10: 全操作系でtab/tabAfter/navigationを必須にし、要求tabIdとの不一致もfail-closedで拒否する。 */
  const operationNavigation = (r: Record<string, unknown>, tabId: number): OperationNavigation => {
    if (!isOperationNavigation(r) || r.tab.tabId !== tabId || (r.tabAfter !== null && r.tabAfter.tabId !== tabId)) {
      throw new Error("rinka: fail-closed（操作後のtabAfter/navigationが不正です）");
    }
    return { tab: r.tab, tabAfter: r.tabAfter, navigation: r.navigation };
  };

  return {
    getMode: (): BackendMode => mode,
    getCapabilities: (): DataCollectionCapability[] => [...dataCollection],
    getStorageAreas: (): StorageArea[] => [...storageAreas],

    /** アドオンからの応答1件（index.ts がフレーム解釈して渡す）。 */
    onMessage: (o: unknown): void => {
      if (!isRecord(o)) return;
      if (o.t === "capabilities") {
        dataCollection = normalizeCapabilities(o.dataCollection);
        storageAreas = normalizeStorageAreas(o.storageAreas);
        return;
      }
      if (o.t === "mode") {
        mode = o.v === "write" ? "write" : "read"; // 寛容に解釈しない（read以外はread）
        // mode通知は pending に影響しない（進行中の呼び出しはそのまま待つ）
        return;
      }
      if (o.t === "resp" && typeof o.id === "number") {
        const p = pending.get(o.id);
        if (p === undefined) return; // 未知id（二重resp等）は無視
        clearTimeout(p.timer);
        pending.delete(o.id);
        if (o.ok !== true) {
          p.reject(fromAddonError(o.error, o.errorCode, o.rawCause));
          return;
        }
        p.resolve(isRecord(o.result) ? o.result : {});
      }
      // ready / cfg は index.ts 側、他は無視
    },

    listTabs: async (): Promise<{ tabs: TabInfo[] }> => {
      const r = await callRecord("tabs/list", {}, "rinka: fail-closed（タブ一覧を取得できません）");
      const raw = r.tabs;
      if (!Array.isArray(raw)) {
        throw new Error("rinka: fail-closed（タブ一覧の応答形が不正です）");
      }
      const tabs = raw.filter(isTabInfo);
      if (tabs.length !== raw.length) throw new Error("rinka: fail-closed（タブ情報が不正です）");
      return { tabs };
    },

    readTab: async (tabId: number, page?: PageRequest): Promise<{ tab: TabInfo; text: string; via?: "fetch"; page?: AddonPage }> => {
      const r = await callRecord("tabs/read", { tabId, ...pagingFields(page) }, "rinka: fail-closed（本文を取得できません）");
      if (!isTabInfo(r.tab)) throw new Error("rinka: fail-closed（タブ情報が不正です）");
      if (typeof r.text !== "string") throw new Error("rinka: fail-closed（本文が文字列ではありません）");
      const validPage = addonPage(r, page, r.text);
      const via = r.via === "fetch" ? "fetch" : undefined;
      // 仕様会議第4回・会議決定1: fetchフォールバック経由の印のみ通す（無印=scripting）
      return {
        tab: r.tab,
        text: r.text,
        ...(via === undefined ? {} : { via }),
        ...(validPage === undefined ? {} : { page: validPage }),
      };
    },

    screenshot: async (tabId: number): Promise<{ tab: TabInfo; base64: string }> => {
      const r = await callRecord("tabs/capture", { tabId }, "rinka: fail-closed（スクリーンショットを取得できません）");
      if (!isTabInfo(r.tab)) throw new Error("rinka: fail-closed（タブ情報が不正です）");
      if (typeof r.base64 !== "string" || r.base64.length === 0) {
        throw new Error("rinka: fail-closed（スクリーンショットが空/不正です）");
      }
      return { tab: r.tab, base64: r.base64 };
    },

    searchHistory: async (query: string, limit: number): Promise<HistoryRow[]> => {
      const r = await callRecord("history/search", { query, limit }, "rinka: fail-closed（履歴を検索できません）");
      const raw = r.rows;
      if (!Array.isArray(raw)) {
        throw new Error("rinka: fail-closed（履歴の応答形が不正です）");
      }
      const rows = raw.filter(isHistoryRow);
      if (rows.length !== raw.length) throw new Error("rinka: fail-closed（履歴行が不正です）");
      return rows;
    },

    selectOptions: async (tabId: number, selector: string): Promise<{ tab: TabInfo; selects: SelectInfo[] }> => {
      const r = await callRecord("selects/list", { tabId, selector }, "rinka: fail-closed（select一覧を取得できません）");
      if (!isTabInfo(r.tab)) throw new Error("rinka: fail-closed（タブ情報が不正です）");
      const raw = r.selects;
      if (!Array.isArray(raw)) {
        throw new Error("rinka: fail-closed（select一覧の応答形が不正です）");
      }
      const selects = raw.filter(isSelectInfo);
      if (selects.length !== raw.length) throw new Error("rinka: fail-closed（select情報が不正です）");
      return { tab: r.tab, selects };
    },

    pageProbe: async (tabId: number, selector: string, limit: number): Promise<{ tab: TabInfo; total: number; elements: ProbeElement[] }> => {
      const r = await callRecord("probe/list", { tabId, selector, limit }, "rinka: fail-closed（要素一覧を取得できません）");
      if (!isTabInfo(r.tab)) throw new Error("rinka: fail-closed（タブ情報が不正です）");
      if (typeof r.total !== "number") throw new Error("rinka: fail-closed（要素一覧の応答形が不正です）");
      const raw = r.elements;
      if (!Array.isArray(raw)) throw new Error("rinka: fail-closed（要素一覧の応答形が不正です）");
      const elements = raw.filter(isProbeElement);
      if (elements.length !== raw.length) throw new Error("rinka: fail-closed（要素情報が不正です）");
      return { tab: r.tab, total: r.total, elements };
    },

    tableRead: async (tabId: number, selector: string, limit: number): Promise<{ tab: TabInfo; tables: TableInfo[] }> => {
      const r = await callRecord("tables/list", { tabId, selector, limit }, "rinka: fail-closed（表一覧を取得できません）");
      if (!isTabInfo(r.tab)) throw new Error("rinka: fail-closed（タブ情報が不正です）");
      const raw = r.tables;
      if (!Array.isArray(raw)) throw new Error("rinka: fail-closed（表一覧の応答形が不正です）");
      const tables = raw.filter(isTableInfo);
      if (tables.length !== raw.length) throw new Error("rinka: fail-closed（表情報が不正です）");
      return { tab: r.tab, tables };
    },

    waitTab: async (tabId: number, urlContains: string | null, textContains: string | null, timeoutSec: number): Promise<{ tab: TabInfo; matched: "url" | "text" | null; elapsedMs: number }> => {
      const r = await callRecord("tabs/wait", { tabId, urlContains, textContains, timeoutSec }, "rinka: fail-closed（条件待ちに失敗しました）");
      if (!isTabInfo(r.tab)) throw new Error("rinka: fail-closed（タブ情報が不正です）");
      const matched = r.matched;
      if (matched !== "url" && matched !== "text" && matched !== null) {
        throw new Error("rinka: fail-closed（条件待ちの応答形が不正です）");
      }
      if (typeof r.elapsedMs !== "number") throw new Error("rinka: fail-closed（条件待ちの応答形が不正です）");
      return { tab: r.tab, matched, elapsedMs: r.elapsedMs };
    },

    fetchUrl: async (url: string, method: "GET" | "HEAD", headers: HttpHeader[], page?: PageRequest): Promise<FetchUrlResult> => {
      const r = await callRecord("net/fetch", { url, method, headers, ...pagingFields(page) }, "rinka: fail-closed（URLを取得できません）");
      if (typeof r.status !== "number" || typeof r.ok !== "boolean" || typeof r.body !== "string" || typeof r.contentType !== "string") {
        throw new Error("rinka: fail-closed（fetch応答の形が不正です）");
      }
      const validPage = addonPage(r, page, r.body);
      return {
        status: r.status,
        ok: r.ok,
        contentType: r.contentType,
        body: r.body,
        ...(validPage === undefined ? {} : { page: validPage }),
      };
    },

    fetchPage: async (tabId: number, url: string, method: "GET" | "HEAD", page?: PageRequest): Promise<FetchPageResult> => {
      const r = await callRecord("page/fetch", { tabId, url, method, ...pagingFields(page) }, "rinka: fail-closed（ページからURLを取得できません）");
      if (!isTabInfo(r.tab) || r.tab.tabId !== tabId || r.url !== url || r.method !== method) {
        throw new Error("rinka: fail-closed（fetch_pageの応答が要求と一致しません）");
      }
      const requestOrigin = pageRequestOrigin(url);
      if (requestOrigin === null || pageRequestOrigin(r.url) !== requestOrigin || pageRequestOrigin(r.tab.url) !== requestOrigin || pageRequestOrigin(r.responseUrl) !== requestOrigin) {
        throw new Error("rinka: fail-closed（fetch_pageのoriginが要求と一致しません）");
      }
      if (typeof r.responseUrl !== "string" || typeof r.status !== "number" || !Number.isInteger(r.status) || r.status < 100 || r.status > 599 || typeof r.ok !== "boolean" || typeof r.contentType !== "string" || typeof r.body !== "string") {
        throw new Error("rinka: fail-closed（fetch_page応答の形が不正です）");
      }
      const validPage = addonPage(r, page, r.body);
      return {
        tab: r.tab, url, method, responseUrl: r.responseUrl, status: r.status, ok: r.ok,
        contentType: r.contentType, body: r.body,
        ...(validPage === undefined ? {} : { page: validPage }),
      };
    },

    readStorage: async (tabId: number, key: string, area: StorageArea, database?: string, store?: string, page?: PageRequest): Promise<StorageValue> => {
      const indexed = area === "indexeddb";
      if (indexed && (typeof database !== "string" || database.length === 0 || database.length > 200 || typeof store !== "string" || store.length === 0 || store.length > 200)) {
        throw new Error("rinka: fail-closed（IndexedDBのdatabase/storeが不正です）");
      }
      if (!indexed && (database !== undefined || store !== undefined)) {
        throw new Error("rinka: fail-closed（database/storeはIndexedDBだけに指定できます）");
      }
      const storageName = indexed ? "IndexedDB" : area === "cookie" ? "cookie" : `${area}Storage`;
      const requestArgs: Record<string, unknown> = indexed
        ? { tabId, key, area, database, store, ...pagingFields(page) }
        : { tabId, key, area, ...pagingFields(page) };
      const r = await callRecord("storage/get", requestArgs, `rinka: fail-closed（${storageName}を取得できません）`);
      const locatorMismatch = indexed
        ? r.database !== database || r.store !== store
        : Object.prototype.hasOwnProperty.call(r, "database") || Object.prototype.hasOwnProperty.call(r, "store");
      if (!isTabInfo(r.tab) || r.tab.tabId !== tabId || r.key !== key || r.area !== area || locatorMismatch) {
        throw new Error("rinka: fail-closed（read_storageの応答が要求と一致しません）");
      }
      if (typeof r.value !== "string" && r.value !== null || typeof r.exists !== "boolean" || typeof r.truncated !== "boolean") {
        throw new Error("rinka: fail-closed（read_storage値の応答形が不正です）");
      }
      if (r.exists === false && (r.value !== null || r.truncated) || r.exists === true && typeof r.value !== "string") {
        throw new Error("rinka: fail-closed（read_storageのexists/value/truncatedが矛盾しています）");
      }
      const validPage = addonPage(r, page, typeof r.value === "string" ? r.value : "");
      if (validPage !== undefined && r.truncated !== validPage.truncated) {
        throw new Error("rinka: fail-closed（read_storageのtruncatedとpage metadataが矛盾しています）");
      }
      return {
        tab: r.tab,
        value: r.value,
        exists: r.exists,
        truncated: r.truncated,
        ...(validPage === undefined ? {} : { page: validPage }),
      };
    },

    // ---- v2 書込み ----

    openTab: async (url: string, active: boolean): Promise<{ tab: TabInfo }> => {
      const r = await callRecord("tabs/open", { url, active }, "rinka: fail-closed（タブを開けません）");
      if (!isTabInfo(r.tab)) throw new Error("rinka: fail-closed（新タブ情報が不正です）");
      return { tab: r.tab };
    },

    closeTab: async (tabId: number): Promise<{ tab: TabInfo }> => {
      const r = await callRecord("tabs/close", { tabId }, "rinka: fail-closed（タブを閉じられません）");
      if (!isTabInfo(r.tab)) throw new Error("rinka: fail-closed（タブ情報が不正です）");
      return { tab: r.tab };
    },

    activateTab: async (tabId: number): Promise<{ tab: TabInfo }> => {
      const r = await callRecord("tabs/activate", { tabId }, "rinka: fail-closed（タブを切り替えられません）");
      if (!isTabInfo(r.tab)) throw new Error("rinka: fail-closed（タブ情報が不正です）");
      return { tab: r.tab };
    },

    navigateTab: async (tabId: number, url: string): Promise<OperationNavigation> => {
      const r = await callRecord("tabs/navigate", { tabId, url }, "rinka: fail-closed（タブを遷移させられません）");
      return operationNavigation(r, tabId);
    },

    reloadTab: async (tabId: number, bypassCache: boolean): Promise<OperationNavigation> => {
      const r = await callRecord("tabs/reload", { tabId, bypassCache }, "rinka: fail-closed（タブを再読込できません）");
      return operationNavigation(r, tabId);
    },

    goTab: async (tabId: number, dir: "back" | "forward"): Promise<OperationNavigation> => {
      const r = await callRecord(`tabs/${dir}`, { tabId }, `rinka: fail-closed（タブを${dir === "back" ? "戻" : "進"}められません）`);
      return operationNavigation(r, tabId);
    },

    pageClick: async (tabId: number, target: { selector?: string; x?: number; y?: number }): Promise<PageClickResult> => {
      const args: Record<string, unknown> = { tabId };
      if (typeof target.selector === "string") args.selector = target.selector;
      if (typeof target.x === "number") args.x = target.x;
      if (typeof target.y === "number") args.y = target.y;
      const r = await callRecord("page/click", args, "rinka: fail-closed（クリックできません）");
      return { ...operationNavigation(r, tabId), element: typeof r.element === "string" ? r.element : "" };
    },

    pageFill: async (tabId: number, fields: FillField[], sudo: { fill: boolean; urls: string[] }): Promise<PageFillResult> => {
      const r = await callRecord(
        "page/fill",
        { tabId, fields, sudoFill: sudo.fill, sudoFillUrls: sudo.urls },
        "rinka: fail-closed（フォームに入力できません）",
      );
      const raw = r.fields;
      if (!Array.isArray(raw)) throw new Error("rinka: fail-closed（fill結果の応答形が不正です）");
      const results = raw.filter(isFillFieldResult);
      if (results.length !== raw.length) throw new Error("rinka: fail-closed（fill結果が不正です）");
      return { ...operationNavigation(r, tabId), fields: results };
    },

    pageScroll: async (tabId: number, direction: "up" | "down", amount: number): Promise<PageScrollResult> => {
      const r = await callRecord("page/scroll", { tabId, direction, amount }, "rinka: fail-closed（スクロールできません）");
      return { ...operationNavigation(r, tabId), scrollY: typeof r.scrollY === "number" ? r.scrollY : 0 };
    },

    pageKey: async (tabId: number, key: PageKey, times: number): Promise<PageKeyResult> => {
      const r = await callRecord("page/key", { tabId, key, times }, "rinka: fail-closed（キーを合成できません）");
      if (r.key !== key || r.times !== times) {
        throw new Error("rinka: fail-closed（page_keyの応答が要求と一致しません）");
      }
      return { ...operationNavigation(r, tabId), key, times };
    },
  };
};
