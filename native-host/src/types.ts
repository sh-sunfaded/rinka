/**
 * rinka native-host/src/types.ts : 型の中心。構文規約: const アロー関数と type 中心
 * （function宣言・interface不使用・as断言不使用・any禁止・Date.now禁止・空catch禁止）。
 *
 * Backend = 「Firefoxから情報を引けるもの」の抽象。v1ではAddonBackend（Native Messaging経由）のみ。
 * v0のMarionette実装とplaces.sqlite直接読みは廃止。
 * v2: 書込み系の型とmode（READ/WRITE）を追加。対象ガード・スキーム検査はaddon側、
 *     modeガードの二次（host側）はtools.ts、一次（addon側）はbackground.js。
 * 形状ガード（isRecord等）は「応答の形が不正ならfail-closed（寛容に解釈しない）」の実行側。
 * as断言の代わりにここで絞り込んだ型だけを下流に流す。
 */

export type TabInfo = {
  tabId: number;
  url: string;
  title: string;
  active: boolean;
};

/** C11: hostが正規化したpage要求。explicitは応答metadata政策だけでaddonへは送らない。 */
export type PageRequest = {
  offset: number;
  limit: number;
  explicit: boolean;
};

/** C11: addonが実際に返したcode-point windowの根拠。hostのbyte切断前の値を照合する。 */
export type AddonPage = {
  offset: number;
  total: number;
  truncated: boolean;
  nextOffset: number | null;
};

/** C10: 操作直後の観察状態。same-URL completeだけではcommittedへ昇格させない。 */
export type NavigationState = "pending" | "committed" | "unknown";

export type OperationNavigation = {
  tab: TabInfo;
  tabAfter: TabInfo | null;
  navigation: NavigationState;
};

export type PageClickResult = OperationNavigation & { element: string };
export type PageFillResult = OperationNavigation & { fields: FillFieldResult[] };
export type PageScrollResult = OperationNavigation & { scrollY: number };
export type PageKeyResult = OperationNavigation & { key: PageKey; times: number };

export type HistoryRow = {
  url: string;
  title: string;
  visitCount: number;
  lastVisit: string; // ISO 8601（無ければ null）
};

/** select_options の選択肢1件（in-pageで上限適用済み。valueはpage_fillにそのまま渡せる）。 */
export type SelectOption = {
  value: string;
  text: string;
  selected: boolean;
};

/** select_options の1要素。optionCountは上限適用前の実数（optionsは頭から50件まで）。 */
export type SelectInfo = {
  index: number;
  id: string;
  name: string;
  multiple: boolean;
  optionCount: number;
  options: SelectOption[];
};

/** page_probe の矩形（Math.round 済み整数。x/y/w/h）。 */
export type ProbeRect = {
  x: number;
  y: number;
  w: number;
  h: number;
};

/** page_probe の中心点（Math.round 済み整数。page_click の x/y に直結）。 */
export type ProbePoint = {
  x: number;
  y: number;
};

/** page_probe の1要素（in-page上限適用済み・固定欄のみで任意JSなし。href/src/valueは該当要素のみ非null。srcはv0.4.4）。 */
export type ProbeElement = {
  index: number;
  tag: string;
  id: string;
  classes: string[];
  text: string;
  href: string | null;
  src: string | null;
  value: string | null;
  rect: ProbeRect;
  center: ProbePoint;
  visible: boolean;
};

/** table_read の1表（in-page上限適用済み・rowCountは上限前の実行数。rowspan/colspanは平置き=既知限界）。 */
export type TableInfo = {
  index: number;
  id: string;
  headers: string[];
  rows: string[][];
  rowCount: number;
};

/** fetch_url のリクエストヘッダー1件（仕様会議第5回）。valueの監査記録はバイト長のみ（家規5）。 */
export type HttpHeader = {
  name: string;
  value: string;
};

/** fetch_url の応答。401等のHTTPエラーも「エラー」でなく応答としてそのまま返す（ネットワーク失敗のみ例外）。 */
export type FetchUrlResult = {
  status: number;
  ok: boolean;
  contentType: string;
  body: string;
  page?: AddonPage;
};

/** fetch_page の応答（C2）。ページ本人のfetchだけを使い、要求と応答のoriginをbackendでも照合する。 */
export type FetchPageResult = {
  tab: TabInfo;
  url: string;
  method: "GET" | "HEAD";
  responseUrl: string;
  status: number;
  ok: boolean;
  contentType: string;
  body: string;
  page?: AddonPage;
};

/** read_storage の応答（v0.4.4）。exists=falseのときvalueはnull。包装は tools.ts の wrapUntrusted。 */
export type StorageValue = {
  tab: TabInfo;
  value: string | null;
  exists: boolean;
  truncated: boolean;
  page?: AddonPage;
};

export type BackendMode = "read" | "write";

/** Firefox 140 optional data collection。B2で強制する2分類だけを既知とする。 */
export type DataCollectionCapability = "personallyIdentifyingInfo" | "authenticationInfo";

/** C3/C4/C5: page storageの読み取りarea。indexeddbはdatabaseとstoreを必須とする。 */
export type StorageArea = "local" | "session" | "cookie" | "indexeddb";

/** page_fill の入力欄（1..20）。valueの監査記録は長さのみ（家規5）。 */
export type FillField = {
  selector: string;
  value: string;
};

export type FillFieldResult = {
  selector: string;
  valueLength: number;
};

export type PageKey = "Enter" | "Tab" | "Escape" | "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" | "Home" | "End" | "PageUp" | "PageDown" | "Backspace" | "Delete";

export const PAGE_KEYS: readonly PageKey[] = [
  "Enter", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Home", "End", "PageUp", "PageDown", "Backspace", "Delete",
];

export const isPageKey = (value: unknown): value is PageKey =>
  typeof value === "string" && PAGE_KEYS.some((key) => key === value);

export type Backend = {
  /** addonから通知されたoptional data collection consent。初期値は空（fail-closed）。 */
  getCapabilities: () => DataCollectionCapability[];
  /** C3/C4: addonから通知されたarea別storage consent。初期値は空（fail-closed）。 */
  getStorageAreas: () => StorageArea[];
  /** タブ一覧。privateウィンドウは manifest の incognito:not_allowed により不可視。 */
  listTabs: () => Promise<{ tabs: TabInfo[] }>;
  /** 指定タブの本文（innerText・maxCharsはbackend側で計算済み）。via="fetch"はscripting拒否時のfetchフォールバック経由（仕様会議第4回・無印=scripting）。 */
  readTab: (tabId: number, page?: PageRequest) => Promise<{ tab: TabInfo; text: string; via?: "fetch"; page?: AddonPage }>;
  /** 指定タブのPNG（base64・1メッセージで受ける）。 */
  screenshot: (tabId: number) => Promise<{ tab: TabInfo; base64: string }>;
  /** 履歴検索（browser.history API 経由のみ・新しい順）。 */
  searchHistory: (query: string, limit: number) => Promise<HistoryRow[]>;
  /** 指定タブ内のセレクタに一致するselect要素の選択肢一覧（in-page上限適用済み・v4）。 */
  selectOptions: (tabId: number, selector: string) => Promise<{ tab: TabInfo; selects: SelectInfo[] }>;
  /** 指定タブ内のセレクタに一致する要素の列挙（固定欄のみ・totalは上限前の一致数・v4）。 */
  pageProbe: (tabId: number, selector: string, limit: number) => Promise<{ tab: TabInfo; total: number; elements: ProbeElement[] }>;
  /** 指定タブ内の表の構造列挙（in-page上限適用済み・rowCountは上限前の行数・v4）。 */
  tableRead: (tabId: number, selector: string, limit: number) => Promise<{ tab: TabInfo; tables: TableInfo[] }>;
  /** 条件待ち（urlContains/textContains の先着・timeoutSecは1..10）。matched=null はタイムアウト（継続判断は呼び出し側）。 */
  waitTab: (tabId: number, urlContains: string | null, textContains: string | null, timeoutSec: number) => Promise<{ tab: TabInfo; matched: "url" | "text" | null; elapsedMs: number }>;
  /** 拡張fetchでのURL取得（GET/HEAD・cookie込み・仕様会議第5回）。送り先originは自開タブ限定をaddon側で強制。
   *  HTTP statusはそのまま返す（401等もエラーにしない）。bodyはaddon側で100k字スライス済み・バイト上限はhost側。 */
  fetchUrl: (url: string, method: "GET" | "HEAD", headers: HttpHeader[], page?: PageRequest) => Promise<FetchUrlResult>;
  /** C2: 指定タブと同一originへ、ページのprincipalでGET/HEADする。拡張fetchへのfallbackはない。 */
  fetchPage: (tabId: number, url: string, method: "GET" | "HEAD", page?: PageRequest) => Promise<FetchPageResult>;
  /** C3/C4/C5: 指定タブのstorageから1つの値。indexeddbのみdatabase/storeを必須とする（fetchフォールバックは不可）。 */
  readStorage: (tabId: number, key: string, area: StorageArea, database?: string, store?: string, page?: PageRequest) => Promise<StorageValue>;

  // ---- v2 書込み（ここから下は WRITE 状態のみ。mode追跡は {t:"mode"} フレーム） ----
  /** 現在のmode。初期値read。addonからの {t:"mode"} 通知で変わる。 */
  getMode: () => BackendMode;
  /** tab = 実行後の新タブ。open は対象ガードで無条件に可（自開タブになる）。 */
  openTab: (url: string, active: boolean) => Promise<{ tab: TabInfo }>;
  /** tab = 実行前に採取した tabInfo（close後は取得不能なため。監査の正本）。 */
  closeTab: (tabId: number) => Promise<{ tab: TabInfo }>;
  /** activate は全タブ可（対象ガード外）。tab = 実行前採取。 */
  activateTab: (tabId: number) => Promise<{ tab: TabInfo }>;
  /** C10: tab = 実行前、tabAfter = 直後取得、navigation = pending/committed/unknown。 */
  navigateTab: (tabId: number, url: string) => Promise<OperationNavigation>;
  /** C10: same-URL reloadをcompleteだけでcommittedとはみなさない。 */
  reloadTab: (tabId: number, bypassCache: boolean) => Promise<OperationNavigation>;
  /** go_back / go_forward 共用。戻り先は事前検証不能・既知限界。 */
  goTab: (tabId: number, dir: "back" | "forward") => Promise<OperationNavigation>;
  /** click。element = クリック先要素の概要（tagName#id など）。 */
  pageClick: (tabId: number, target: { selector?: string; x?: number; y?: number }) => Promise<PageClickResult>;
  /** fill（一括・全欄事前検査）。sudo は password 欄の許可（RINKA_SUDO_FILL / _URLS、境界照合はin-page）。 */
  pageFill: (tabId: number, fields: FillField[], sudo: { fill: boolean; urls: string[] }) => Promise<PageFillResult>;
  /** scroll。scrollY = 実行後のスクロール位置。 */
  pageScroll: (tabId: number, direction: "up" | "down", amount: number) => Promise<PageScrollResult>;
  /** C1: 固定語彙の合成key。modifierとbrowser reserved shortcutは受付ない。 */
  pageKey: (tabId: number, key: PageKey, times: number) => Promise<PageKeyResult>;
};

// ---- 形状ガード（as断言の代替。全下流はこれで絞り込んだ型だけを使う） ----

/** JSONオブジェクト（配列は含めない）。未知の応答はまずこれで受ける。 */
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const isAddonPage = (v: unknown): v is AddonPage =>
  isRecord(v) &&
  typeof v.offset === "number" && Number.isSafeInteger(v.offset) && v.offset >= 0 &&
  typeof v.total === "number" && Number.isSafeInteger(v.total) && v.total >= 0 &&
  typeof v.truncated === "boolean" &&
  (v.nextOffset === null || typeof v.nextOffset === "number" && Number.isSafeInteger(v.nextOffset) && v.nextOffset >= 0);

/** C11: addonのwindowが要求と総code point数から一意に導けることまで検査する。 */
export const requireAddonPage = (value: unknown, request: PageRequest, text: string): AddonPage => {
  const fail = (): never => { throw new Error("rinka: fail-closed（page metadataが要求と一致しません）"); };
  if (!isAddonPage(value) || value.offset !== request.offset) return fail();
  const start = Math.min(request.offset, value.total);
  const remaining = request.offset < value.total ? value.total - request.offset : 0;
  const expectedLength = Math.min(request.limit, remaining);
  const expectedTruncated = start + expectedLength < value.total;
  const expectedNextOffset = expectedTruncated ? start + expectedLength : null;
  if (Array.from(text).length !== expectedLength || value.truncated !== expectedTruncated || value.nextOffset !== expectedNextOffset) {
    return fail();
  }
  return value;
};

/** TabInfo は4欄とも検査（fail-closed。応答は信頼しない）。 */
export const isTabInfo = (v: unknown): v is TabInfo =>
  isRecord(v) &&
  typeof v.tabId === "number" &&
  typeof v.url === "string" &&
  typeof v.title === "string" &&
  typeof v.active === "boolean";

export const isNavigationState = (v: unknown): v is NavigationState =>
  v === "pending" || v === "committed" || v === "unknown";

/** C10の操作応答。後取得失敗のnullはunknownだけに許し、成功状態への偽装を防ぐ。 */
export const isOperationNavigation = (v: unknown): v is OperationNavigation =>
  isRecord(v) &&
  isTabInfo(v.tab) &&
  (v.tabAfter === null || isTabInfo(v.tabAfter)) &&
  isNavigationState(v.navigation) &&
  (v.tabAfter !== null || v.navigation === "unknown");

/** 履歴行。lastVisit はISO文字列かnull。 */
export const isHistoryRow = (v: unknown): v is HistoryRow =>
  isRecord(v) &&
  typeof v.url === "string" &&
  typeof v.title === "string" &&
  typeof v.visitCount === "number" &&
  (typeof v.lastVisit === "string" || v.lastVisit === null);

/** fill応答の1欄。値そのものは応響にも乗らない（selectorと長さのみ）。 */
export const isFillFieldResult = (v: unknown): v is FillFieldResult =>
  isRecord(v) && typeof v.selector === "string" && typeof v.valueLength === "number";

/** select一覧の選択肢1件。 */
export const isSelectOption = (v: unknown): v is SelectOption =>
  isRecord(v) && typeof v.value === "string" && typeof v.text === "string" && typeof v.selected === "boolean";

/** select一覧の1要素（optionsの中身まで検査。不正はfail-closed）。 */
export const isSelectInfo = (v: unknown): v is SelectInfo =>
  isRecord(v) &&
  typeof v.index === "number" &&
  typeof v.id === "string" &&
  typeof v.name === "string" &&
  typeof v.multiple === "boolean" &&
  typeof v.optionCount === "number" &&
  Array.isArray(v.options) &&
  v.options.every(isSelectOption);

/** probeの中心点（整数）。 */
export const isProbePoint = (v: unknown): v is ProbePoint =>
  isRecord(v) && typeof v.x === "number" && typeof v.y === "number";

/** probeの矩形（整数4欄）。 */
export const isProbeRect = (v: unknown): v is ProbeRect =>
  isRecord(v) && typeof v.x === "number" && typeof v.y === "number" && typeof v.w === "number" && typeof v.h === "number";

/** probeの1要素（固定欄のみ。classes/textは上限適用済み、href/valueは該当要素のみ非null）。 */
export const isProbeElement = (v: unknown): v is ProbeElement =>
  isRecord(v) &&
  typeof v.index === "number" &&
  typeof v.tag === "string" &&
  typeof v.id === "string" &&
  Array.isArray(v.classes) &&
  v.classes.every((c) => typeof c === "string") &&
  typeof v.text === "string" &&
  (typeof v.href === "string" || v.href === null) &&
  (typeof v.src === "string" || v.src === null) &&
  (typeof v.value === "string" || v.value === null) &&
  isProbeRect(v.rect) &&
  isProbePoint(v.center) &&
  typeof v.visible === "boolean";

/** 表1件（rowsの中身まで検査。不正はfail-closed）。 */
export const isTableInfo = (v: unknown): v is TableInfo =>
  isRecord(v) &&
  typeof v.index === "number" &&
  typeof v.id === "string" &&
  Array.isArray(v.headers) &&
  v.headers.every((h) => typeof h === "string") &&
  Array.isArray(v.rows) &&
  v.rows.every((r) => Array.isArray(r) && r.every((c) => typeof c === "string")) &&
  typeof v.rowCount === "number";

// ---- v3 マクロ（run_macro・仕様会議第1回 2026-11-27採決） ----

/** C10: ステップの期待値。select配列は順序まで完全一致し、遷移URLはcommittedなtabAfterだけを照合する。 */
export type MacroExpect = {
  urlContains?: string;
  text?: string;
  valueLengths?: number[];
  selectedValues?: string[];
  selectedTexts?: string[];
  optionCount?: number;
};

/** run_macro の1ステップ。callは既存工具名・tabはラベル参照（argsにtabIdは入れない）。 */
export type MacroStep = {
  call: string;
  tab?: string;
  args: Record<string, unknown>;
  expect?: MacroExpect;
};

/** C9 応答超過時だけ付与するtruncation metadata。省略は常にstep report単位。 */
export type MacroResponseTruncation = {
  truncated: boolean;
  completedSteps: number;
  omittedSteps: number;
  totalSteps: number;
  maxResponseBytes: number;
  tabsOmitted?: boolean;
};

/** マクロステップの形状ガード（fail-closed。語彙・ラベル生命周期は tools.ts の静的検査が担う）。 */
export const isMacroStep = (v: unknown): v is MacroStep =>
  isRecord(v) &&
  typeof v.call === "string" &&
  v.call.length > 0 &&
  (v.tab === undefined || typeof v.tab === "string") &&
  isRecord(v.args) &&
  (v.expect === undefined || isRecord(v.expect));
