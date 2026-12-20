/**
 * rinka native-host/src/errors.ts: addonとMCPで共通する構造化error。
 * code・利用者向けmessage・短いrawCauseを分け、従来のError文言も後方互換で保持する。
 */

import { isRecord } from "./types.ts";

export type ErrorCode =
  | "TAB_NOT_LOADED"
  | "VIEWER_UNSUPPORTED"
  | "HOST_PERMISSION_DENIED"
  | "INJECTION_FAILED"
  | "FETCH_FAILED"
  | "NATIVE_HOST_UNAVAILABLE";

export type StructuredError = Error & { code: ErrorCode; rawCause: string };
export type StructuredErrorPayload = { code: ErrorCode; message: string; rawCause: string };

export const ERROR_CODES: ErrorCode[] = [
  "TAB_NOT_LOADED",
  "VIEWER_UNSUPPORTED",
  "HOST_PERMISSION_DENIED",
  "INJECTION_FAILED",
  "FETCH_FAILED",
  "NATIVE_HOST_UNAVAILABLE",
];

export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  TAB_NOT_LOADED: "タブの読み込みが完了していません。読み込み完了後に再実行してください",
  VIEWER_UNSUPPORTED: "このタブはFirefoxの内蔵viewer（JSON/PDFなど）のため、このページ内操作には対応していません",
  HOST_PERMISSION_DENIED: "このサイトへのアクセス権限が未許可です。about:addons → rinka → 「権限」で「すべてのウェブサイトのデータへのアクセス」を許可してください",
  INJECTION_FAILED: "ページ内への注入に失敗しました。タブの状態を確認して再実行してください",
  FETCH_FAILED: "fetchによる取得に失敗しました。ネットワーク・DNS・オフライン・対象URLの到達性を確認してください",
  NATIVE_HOST_UNAVAILABLE: "native hostに接続できません。native hostの登録、Node、rinkaがONであることを確認してください",
};

export const isErrorCode = (v: unknown): v is ErrorCode =>
  typeof v === "string" && ERROR_CODES.some((code) => code === v);

/** rawCauseは Unicode code point で500字まで。surrogate pairを途中で切らない。 */
export const clipRawCause = (v: unknown): string =>
  v === undefined || v === null ? "" : Array.from(String(v)).slice(0, 500).join("");

export const makeError = (code: ErrorCode, rawCause: unknown, message?: string): StructuredError =>
  Object.assign(new Error(message ?? ERROR_MESSAGES[code]), { code, rawCause: clipRawCause(rawCause) });

/** addon応答を復元する。codeが不正なら構造化として信用せず、従来Errorへフォールバックする。 */
export const fromAddonError = (message: unknown, code: unknown, rawCause: unknown): Error => {
  const text = typeof message === "string" && message.length > 0 ? message : "アドオンがエラーを返しました（詳細なし）";
  if (!isErrorCode(code)) return new Error(text);
  return makeError(code, typeof rawCause === "string" ? rawCause : text, text);
};

/** MCPへ出す欄だけを取り出す。通常ErrorにはstructuredContentを追加しない。 */
export const toStructuredError = (e: unknown): StructuredErrorPayload | null => {
  if (!isRecord(e) || !isErrorCode(e.code) || typeof e.message !== "string" || typeof e.rawCause !== "string") return null;
  return { code: e.code, message: e.message, rawCause: clipRawCause(e.rawCause) };
};
