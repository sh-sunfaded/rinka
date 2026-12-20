/**
 * rinka native-host/src/capabilities.ts - Firefox optional data collection consent のhost側強制。
 * addonからの通知だけを信頼し、初期値・不正値・読込失敗はすべて空＝拒否へ倒す。
 * header値・fill値はここを通さない。capability名だけを扱う。
 */

import type { Backend, DataCollectionCapability, StorageArea } from "./types.ts";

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

/** C3/C4/C5: local/session/cookie/indexeddbの同意だけを扱う。page storageのkey名とvalueはhostへ通知しない。 */
export const STORAGE_AREA_GUIDE: Record<StorageArea, string> = {
  local: "rinka: localStorageの読み取りは既定OFFです。rinkaオプションで localStorage を許可してください",
  session: "rinka: sessionStorageの読み取りは既定OFFです。rinkaオプションで sessionStorage を許可してください",
  cookie: "rinka: document.cookieの読み取りは既定OFFです。rinkaオプションで cookie を許可してください",
  indexeddb: "rinka: IndexedDBの読み取りは既定OFFです。rinkaオプションで IndexedDB を許可してください",
};

export const isStorageArea = (value: unknown): value is StorageArea =>
  value === "local" || value === "session" || value === "cookie" || value === "indexeddb";

export const normalizeStorageAreas = (value: unknown): StorageArea[] => {
  if (!Array.isArray(value)) return [];
  const out: StorageArea[] = [];
  for (const item of value) {
    if (isStorageArea(item) && !out.includes(item)) out.push(item);
  }
  return out;
};

/** 選択areaの同意をbackend・監査の前で強制する。未許可と未知areaは拒否する。 */
export const requireStorageArea = (backend: Pick<Backend, "getStorageAreas">, area: StorageArea): void => {
  if (!isStorageArea(area)) throw new Error(`rinka: 未知のstorage areaです: ${String(area)}`);
  if (!backend.getStorageAreas().includes(area)) throw new Error(STORAGE_AREA_GUIDE[area]);
};
