/**
 * rinka native-host/src/tool-helpers.ts: toolsの共有helper。
 * bytes/code-pointの境界と引数の共通検査を、定義・validation・実行から分離する。
 */

import { isRecord } from "./types.ts";
import type { AddonPage, PageRequest } from "./types.ts";

/** バイト上限で切る。切れ目がUTF-8文字の途中なら末尾はU+FFFDになるので、それは捨てる（安全側）。 */
export const truncateBytes = (s: string, maxBytes: number): string => {
  const b = Buffer.from(s, "utf8");
  return b.length <= maxBytes ? s : b.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/, "");
};

/** C11: code-point windowの切り出し。addonがpage metadataを返した場合はwindow済みのtextとtotalをそのまま正本とし、
 *  metadataなし（旧addon/mock）の場合はhostがfull textからwindowを切り出す（後方互換fallback）。 */
export const pageWindowText = (text: string, addonPage: AddonPage | undefined, page: PageRequest): { windowText: string; total: number; start: number } => {
  if (addonPage !== undefined) {
    return { windowText: text, total: addonPage.total, start: Math.min(addonPage.offset, addonPage.total) };
  }
  const chars = Array.from(text);
  const total = chars.length;
  const start = Math.min(page.offset, total);
  const remaining = page.offset < total ? total - page.offset : 0;
  const length = Math.min(page.limit, remaining);
  return { windowText: chars.slice(start, start + length).join(""), total, start };
};

/** C11: RINKA_READ_MAX_BYTESで切った後の「実際に返すcode point数」からtruncated/nextOffsetを再計算する。
 *  明示pagingまたは超過時だけmetadataを付け、通常の非超過応答は旧shapeのままにする。 */
export const pageMetadata = (paged: { total: number; start: number }, returnedText: string, page: PageRequest): { truncated?: boolean; nextOffset?: number | null } => {
  const returned = Array.from(returnedText).length;
  const truncated = paged.start + returned < paged.total;
  const nextOffset = truncated ? paged.start + returned : null;
  return page.explicit || truncated ? { truncated, nextOffset } : {};
};

/** ページ本文を信頼できないデータとして包む（家規7）。本文中に包装の閉じタグと同じ文言が
 *  含まれていても包装から脱出させない（仕様会議第3回・2026-11-28採決の案Bエスケープ）。 */
export const wrapUntrusted = (text: string): string => {
  const neutralized = text.split("</rinka-page-content").join("<\\/rinka-page-content");
  return `<rinka-page-content untrusted="true">\n${neutralized}\n</rinka-page-content>`;
};

/** 構造一覧をJSONで包む。JSONは切ると構文が壊れて救えないため、上限超は切らずfail-closedで拒否する
 *  （read_tabの本文と違い truncate しない。select_options/page_probe/table_read 共用）。 */
export const jsonContent = (label: string, value: unknown, maxBytes: number): string => {
  const json = JSON.stringify(value);
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > maxBytes) {
    throw new Error(`${label}が上限を超えています（${bytes}バイト > 上限 ${maxBytes}）。セレクタを絞り込むか上限（RINKA_READ_MAX_BYTES）を上げてください`);
  }
  return wrapUntrusted(json);
};

/** extensionのselectsFuncは60 UTF-16 code unit超をslice(0,60)+"…"へ切る。その出力だけを保守的に検知する。 */
export const isSelectStringCut = (value: string): boolean => value.length === 61 && value.endsWith("…");


export const requireExactArgs = (tool: string, args: Record<string, unknown>, allowed: string[], required: string[]): void => {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new Error(`${tool}: 未知の引数は受付けません: ${key}`);
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) throw new Error(`${tool}: ${key} は必須です`);
  }
};

export const requireTabId = (args: Record<string, unknown>): number => {
  const tabId = args.tabId;
  if (typeof tabId !== "number" || !Number.isInteger(tabId)) {
    throw new Error("tabId は整数で指定してください");
  }
  return tabId;
};

/** open/navigate のURLは http/https のみ（javascript: 等の混入を機械的に断つ）。2048字上限。 */
export const requireHttpUrl = (raw: unknown): string => {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("url は空でない文字列で指定してください");
  }
  if (!/^https?:\/\//i.test(raw)) {
    throw new Error("url は http:// または https:// で始めてください");
  }
  if (raw.length > 2048) {
    throw new Error("url が長すぎます（2048字上限）");
  }
  return raw;
};

/** C2 fetch_page のURL。絶対http(s)・userinfoなしをhostでも固定する。同一originはbackend/addon/in-pageで照合する。 */
export const requirePageFetchUrl = (raw: unknown): string => {
  const rawUrl = requireHttpUrl(raw);
  try {
    const url = new URL(rawUrl);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "" || url.password !== "") {
      throw new Error("fetch_page: url はuserinfoを含まない絶対http(s) URLで指定してください");
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("fetch_page:")) throw e;
    throw new Error("fetch_page: url は絶対http(s) URLで指定してください");
  }
  return rawUrl;
};

/** page_fill の fields 検査（1〜20欄・selector/value 文字数・fill1欄バイト上限）。 */
export const requireFields = (raw: unknown, fillMaxBytes: number): { selector: string; value: string }[] => {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 20) {
    throw new Error("fields は1〜20件の配列で指定してください");
  }
  const out: { selector: string; value: string }[] = [];
  for (const f of raw) {
    if (!isRecord(f)) throw new Error("fields の各要素は {selector, value} です");
    const selector = f.selector;
    const value = f.value;
    if (typeof selector !== "string" || selector.length === 0 || selector.length > 500) {
      throw new Error("selector は1〜500字の文字列で指定してください");
    }
    if (typeof value !== "string") throw new Error("value は文字列で指定してください");
    if (Buffer.byteLength(value, "utf8") > fillMaxBytes) {
      throw new Error(`value が上限を超えています（1欄${fillMaxBytes}バイトまで）`);
    }
    out.push({ selector, value });
  }
  return out;
};

/** fetch_url の headers 検査（0〜10件・name はRFC 7230トークン字種で重複不可・value 1〜2000字）。
 *  Bearer等が乗るため監査は名前と長さのみ（家規5のfetch_url版）だが、受付時に値の形も検査しておく。 */
export const requireFetchHeaders = (raw: unknown): { name: string; value: string }[] => {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 10) {
    throw new Error("headers は0〜10件の配列で指定してください");
  }
  const out: { name: string; value: string }[] = [];
  const seen = new Set<string>();
  for (const h of raw) {
    if (!isRecord(h) || typeof h.name !== "string" || typeof h.value !== "string") {
      throw new Error("headers の各要素は {name, value} です");
    }
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/.test(h.name)) {
      throw new Error("header の name は1〜100字のRFC 7230トークン字種で指定してください");
    }
    const lower = h.name.toLowerCase();
    if (seen.has(lower)) {
      throw new Error(`header の name が重複しています: ${h.name}`);
    }
    seen.add(lower);
    if (h.value.length < 1 || h.value.length > 2000) {
      throw new Error("header の value は1〜2000字で指定してください");
    }
    out.push({ name: h.name, value: h.value });
  }
  return out;
};

