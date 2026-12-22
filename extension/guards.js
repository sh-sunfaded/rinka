/**
 * rinka : guards.js（拡張側ガードの純関数集）。manifest の background.scripts で
 * background.js より先に読み込まれ、globalThis.rinkaGuards へ一括公開する。
 *
 * ここに入るのは外部状態に触らない純関数だけ（決定論があるのでNode側で直接検査できる:
 * test/run-tests.ts が本ファイルを読み込んで検査する。仕様会議第3回 P2・P3）。
 * アドオンの状態（mode/selfTabs等）は引数の state で渡す設計。
 * in-page関数（fillFunc等）はexecuteScriptで直列化注入されるため外部スコープを参照できず、
 * ここを参照させないこと（sudo境界照合はbackgroundで計算して結果のみ渡す）。
 */

var WRITE_CMDS = new Set([
  "tabs/open",
  "tabs/close",
  "tabs/activate",
  "tabs/navigate",
  "tabs/reload",
  "tabs/back",
  "tabs/forward",
  "page/click",
  "page/fill",
  "page/scroll",
  "page/key",
]);

var WRITE_MODE_GUIDE =
  "書き込みツールはWRITE状態でのみ実行できます。Firefoxのrinkaアイコンをもう1回クリックしてWRITE（バッジW）にしてください";
var TARGET_GUIDE =
  "対象タブは書込み許可集合の外です。WRITE開始時に開いていたユーザータブを書き換えるには、そのタブを開いた状態で WRITE に入り直すか、rinkaに open_tab から開かせてください";
var ENTRY_ORIGIN_GUIDE =
  "このタブはWRITE突入時とは別のサイト（origin）へ移動しています。突入時タブはWRITEに入った時点のoriginに固定され、移動後の書込みは拒否されます（サイトをまたぐ遷移から入力欄を守るため）。このタブを書き込むにはWRITEに入り直すか、rinkaに open_tab から開かせてください";
var FETCH_ORIGIN_GUIDE =
  "送り先のoriginはrinkaがopen_tabで開いたタブと一致しません（fetch_urlは自開タブと同一origin限定・仕様会議第5回）。対象サイトをrinkaに open_tab で開いてから撃ってください";

function msg(e) {
  return e instanceof Error ? e.message : String(e);
}

function tabInfo(t) {
  return { tabId: t.id, url: t.url ?? "", title: t.title ?? "", active: t.active };
}

/** open/navigate のURL: http/https のみ・2048字上限（固定リミッタ）。 */
function requireHttpUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0) throw new Error("url は空でない文字列で指定してください");
  if (!/^https?:\/\//i.test(raw)) throw new Error("url は http:// または https:// で始めてください（実測: " + raw + "）");
  if (raw.length > 2048) throw new Error("url が長すぎます（2048字上限）");
  return raw;
}

/** 書込み対象タブのURL: http/https のみ（内部ページへの書込みは固定拒否）。 */
function requireHttpTab(tab) {
  const u = tab.url ?? "";
  if (u === "about:blank" || u === "") {
    // 実ブラウザ 2026-11-22: open_tab 直後は遷移コミット前なのでここに入る。固定拒否は不変だが案内を分ける
    throw new Error(
      "このタブはまだページの読込が完了していません（about:blank）。画面が表示されてから書き込んでください。" +
        "ずっとabout:blankのままなら外部サイトへの到達性（ネットワーク・DNS・プロキシ）の確認を。書込み先はhttp/httpsのタブのみです"
    );
  }
  if (!/^https?:\/\//i.test(u)) {
    throw new Error("内部ページへの書込みは固定拒否です: " + u + "（書込み先はhttp/httpsのタブのみ）");
  }
}

/** 一次modeガード＋対象ガード。open/activate は対象ガード外（開いた瞬間に自開タブ化／集合を広げない）。 */
function guardWrite(cmd, args, state) {
  if (state.mode !== "write") throw new Error(WRITE_MODE_GUIDE);
  if (cmd !== "tabs/open" && cmd !== "tabs/activate") {
    const t = typeof args.tabId === "number" && Number.isInteger(args.tabId) ? args.tabId : null;
    if (t === null) throw new Error("tabId は整数で指定してください");
    if (!state.selfTabs.has(t) && t !== state.entryActiveTabId) throw new Error(TARGET_GUIDE);
  }
}

/** URL文字列のorigin（scheme://host:port）。http(s)以外はnull（about:blank等のopaque originは比較対象にしない）。 */
function originOf(raw) {
  if (typeof raw !== "string" || !/^https?:\/\//i.test(raw)) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/**
 * 突入時タブのorigin固定（仕様会議第3回 会議決定2）。WRITE突入時に記録したoriginと
 * 書込み時点のタブURLのoriginが一致しなければ拒否する。自開タブはrinka自身が遷移先を
 * 選ぶため脅威モデルが違い、この検査の対象外（tabIdが突入時タブでなければ素通し）。
 * 現在URLがhttp(s)でないときは素通し（requireHttpTabが固定拒否するので二重に文言を出さない）。
 * 突入時originが未記録（http以外のタブで突入）のまま現在がhttp(s)なら拒否（fail-closed）。
 */
function requireEntryOrigin(tabId, tabUrl, state) {
  if (tabId !== state.entryActiveTabId) return;
  const current = originOf(tabUrl);
  if (current === null) return;
  if (state.entryActiveTabOrigin === null || current !== state.entryActiveTabOrigin) {
    throw new Error(ENTRY_ORIGIN_GUIDE);
  }
}

/**
 * sudo fillの境界照合: origin完全一致＋パス境界。startsWith不採用＝bank.example.evil.com型バイパス対策。
 * 空allowlistは全拒否（fail-closed。host側もRINKA_SUDO_FILL=1で空リストなら起動拒否にしてある）。
 * backgroundでこの純関数を呼び、結果の真偽だけをin-pageへ渡す（in-page関数は自己完結のため複製しない）。
 */
function sudoUrlAllowed(locHref, urls) {
  if (typeof locHref !== "string") return false;
  if (!Array.isArray(urls) || urls.length === 0) return false;
  let loc;
  try {
    loc = new URL(locHref);
  } catch {
    return false;
  }
  for (const raw of urls) {
    let u;
    try {
      u = new URL(raw);
    } catch {
      continue; // 無効なURL欄は読み飛ばす（host側で検査済み。保険）
    }
    if (u.origin !== loc.origin) continue;
    const ap = u.pathname && u.pathname !== "" ? u.pathname : "/";
    const lp = loc.pathname && loc.pathname !== "" ? loc.pathname : "/";
    if (ap === "/" || lp === ap || lp.startsWith(ap.endsWith("/") ? ap : ap + "/")) return true;
  }
  return false;
}

/** fetch_url の headers 検査（0〜10件・name はRFC 7230トークン字種で重複不可・value 1〜2000字）。 */
function fetchHeaders(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 10) throw new Error("headers は0〜10件の配列で指定してください");
  const seen = new Set();
  const out = [];
  for (const h of raw) {
    if (typeof h !== "object" || h === null || typeof h.name !== "string" || typeof h.value !== "string") {
      throw new Error("headers の各要素は {name, value} です");
    }
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/.test(h.name)) {
      throw new Error("header の name は1〜100字のRFC 7230トークン字種で指定してください");
    }
    if (h.value.length < 1 || h.value.length > 2000) {
      throw new Error("header の value は1〜2000字で指定してください");
    }
    const lower = h.name.toLowerCase();
    if (seen.has(lower)) throw new Error("header の name が重複しています: " + h.name);
    seen.add(lower);
    out.push({ name: h.name, value: h.value });
  }
  return out;
}

/** fetch_url の送り先origin限定（仕様会議第5回・決定4）。origins は自開タブのorigin列（空なら案内付き拒否）。 */
function requireFetchOrigin(targetUrl, origins) {
  const target = originOf(targetUrl);
  if (target === null) throw new Error("url は http:// または https:// で始めてください（実測: " + targetUrl + "）");
  if (!Array.isArray(origins) || origins.length === 0) {
    throw new Error("rinkaがopen_tabで開いたタブがありません。" + FETCH_ORIGIN_GUIDE);
  }
  for (const o of origins) {
    if (o === target) return;
  }
  throw new Error(FETCH_ORIGIN_GUIDE);
}

const PAGE_KEYS = [
  "Enter", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Home", "End", "PageUp", "PageDown", "Backspace", "Delete",
];

/** C1: host・addon・in-pageの3段で同じ語彙を強制する。modifier含む未知argは存在自体を拒否。 */
function requirePageKeyArgs(args) {
  if (typeof args !== "object" || args === null || Array.isArray(args)) throw new Error("page_key: 引数が不正です");
  const allowed = new Set(["tabId", "key", "times"]);
  for (const name of Object.keys(args)) {
    if (!allowed.has(name)) throw new Error("page_key: modifier・browser reserved shortcut・未知の引数は受付けません: " + name);
  }
  if (typeof args.tabId !== "number" || !Number.isInteger(args.tabId)) throw new Error("page_key: tabId は整数で指定してください");
  if (typeof args.key !== "string" || !PAGE_KEYS.includes(args.key)) throw new Error("page_key: key は固定13語彙で指定してください（F5等のbrowser reserved shortcutは不可）");
  const times = args.times === undefined ? 1 : args.times;
  if (typeof times !== "number" || !Number.isInteger(times) || times < 1 || times > 20) throw new Error("page_key: times は1〜20の整数で指定してください");
  return { tabId: args.tabId, key: args.key, times };
}

/** C11: offset/limitのどちらかがあるときだけpaging要求とみなす（旧hostのdirect callは旧shapeのまま）。 */
function hasPagingArgs(args) {
  return typeof args === "object" && args !== null && !Array.isArray(args) &&
    (Object.prototype.hasOwnProperty.call(args, "offset") || Object.prototype.hasOwnProperty.call(args, "limit"));
}

/** C11: response pagingの正規化（Unicode code point単位・addon側の絶対上限は100万）。 */
function requirePaging(args) {
  if (typeof args !== "object" || args === null || Array.isArray(args)) throw new Error("paging: 引数が不正です");
  const offset = args.offset === undefined ? 0 : args.offset;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("offset は0以上の安全な整数で指定してください");
  }
  const limit = args.limit === undefined ? 100000 : args.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 1000000) {
    throw new Error("limit は1〜1000000の整数で指定してください");
  }
  return { offset, limit, explicit: args.offset !== undefined || args.limit !== undefined };
}

/** C11: code-point window。page.offsetは要求値のまま、nextOffsetはclampしたstartから計算する（hostの照合と同一）。
 *  in-page関数は直列化注入で外部スコープを参照できないため、同じ計算を関数内にもインラインで持たせる。 */
function pageWindow(text, paging) {
  const chars = Array.from(text);
  const total = chars.length;
  const start = Math.min(paging.offset, total);
  const remaining = paging.offset < total ? total - paging.offset : 0;
  const length = Math.min(paging.limit, remaining);
  const truncated = start + length < total;
  return {
    text: chars.slice(start, start + length).join(""),
    page: { offset: paging.offset, total, truncated, nextOffset: truncated ? start + length : null },
  };
}

/** C2: fetch_pageはtabId/url/methodとC11のoffset/limitだけ。対象タブと同一originの絶対http(s)、userinfoなし、GET/HEADに固定する。 */
function requirePageFetchArgs(args, tabUrl) {
  if (typeof args !== "object" || args === null || Array.isArray(args)) throw new Error("fetch_page: 引数が不正です");
  const allowed = new Set(["tabId", "url", "method", "offset", "limit"]);
  for (const name of Object.keys(args)) {
    if (!allowed.has(name)) throw new Error("fetch_page: headers・credential/redirect上書き・関数・未知の引数は受付けません: " + name);
  }
  if (typeof args.tabId !== "number" || !Number.isInteger(args.tabId)) throw new Error("fetch_page: tabId は整数で指定してください");
  const rawUrl = requireHttpUrl(args.url);
  let url;
  let tab;
  try {
    url = new URL(rawUrl);
    tab = new URL(tabUrl);
  } catch {
    throw new Error("fetch_page: url とタブURLは絶対http(s) URLである必要があります");
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "" || url.password !== "") {
    throw new Error("fetch_page: url はuserinfoを含まない絶対http(s) URLで指定してください");
  }
  const tabOrigin = originOf(tabUrl);
  if (tabOrigin === null || url.origin !== tabOrigin) {
    throw new Error("fetch_page: 要求URLのoriginは対象タブと同一originでなければなりません");
  }
  const method = args.method === undefined ? "GET" : args.method;
  if (method !== "GET" && method !== "HEAD") throw new Error("fetch_page: method は GET または HEAD で指定してください");
  const paging = hasPagingArgs(args) ? requirePaging(args) : null;
  return { tabId: args.tabId, url: rawUrl, method, ...(paging === null ? {} : { paging }) };
}

globalThis.rinkaGuards = {
  WRITE_CMDS,
  WRITE_MODE_GUIDE,
  TARGET_GUIDE,
  ENTRY_ORIGIN_GUIDE,
  msg,
  tabInfo,
  requireHttpUrl,
  requireHttpTab,
  guardWrite,
  originOf,
  requireEntryOrigin,
  sudoUrlAllowed,
  FETCH_ORIGIN_GUIDE,
  fetchHeaders,
  requireFetchOrigin,
  requirePageKeyArgs,
  requirePageFetchArgs,
  hasPagingArgs,
  requirePaging,
  pageWindow,
};
