/**
 * rinka native-host/src/capabilities.ts - Firefox optional data collection consent のhost側強制。
 * addonからの通知だけを信頼し、初期値・不正値・読込失敗はすべて空＝拒否へ倒す。
 * header値・fill値はここを通さない。capability名だけを扱う。
 */

import type { Backend, DataCollectionCapability } from "./types.ts";

export const CAPABILITY_GUIDE: Record<DataCollectionCapability, string> = {
  personallyIdentifyingInfo: "rinka: page_fillは既定OFFです。Firefoxのrinkaオプションで personallyIdentifyingInfo（フォーム入力）を許可してください",
  authenticationInfo: "rinka: 認証情報の利用は既定OFFです。Firefoxのrinkaオプションで authenticationInfo（Authorization header・password fill・fetch_page）を許可してください",
};

export const isDataCollectionCapability = (value: unknown): value is DataCollectionCapability =>
  value === "personallyIdentifyingInfo" || value === "authenticationInfo";

/** 通知本文を寛容に解釈しない。配列外・未知名・重複を除いた既知capabilityだけを残す。 */
export const normalizeCapabilities = (value: unknown): DataCollectionCapability[] => {
  if (!Array.isArray(value)) return [];
  const out: DataCollectionCapability[] = [];
  for (const item of value) {
    if (isDataCollectionCapability(item) && !out.includes(item)) out.push(item);
  }
  return out;
};

/** backend呼出しの直前で使う。未許可ならbackendへrequestを送る前に例外を出す。 */
export const requireCapability = (backend: Pick<Backend, "getCapabilities">, capability: DataCollectionCapability): void => {
  if (!backend.getCapabilities().includes(capability)) throw new Error(CAPABILITY_GUIDE[capability]);
};
