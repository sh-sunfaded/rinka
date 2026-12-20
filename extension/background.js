/**
 * rinka — background.js（event page）。v2: 3状態トグル（OFF→READ→WRITE→OFF）。
 * v0.4.6: page_probeのpassword値マスク＋open_tab直後のfetch_urlレース修正（openedTabOrigins）＋rinka-host.sh diagnose追加。
 *
 * トグル = プロセスと権限の管理:
 *   OFF → READ : browser.runtime.connectNative("rinka") → Firefoxがhostをspawn →
 *                hostがHTTPを開き {t:"ready", port} を返す → バッジ ON
 *   READ→WRITE : ここからが書込み。対象ガード初期化（WRITE突入時のアクティブタブ1枚のみ書込み可に・
 *                突入時のoriginを記録して固定）バッジ W（赤）、hostへ {t:"mode", v:"write"} 通知、タイマー開始
 *   WRITE→READ : 自動（RINKA_WRITE_TIMEOUT_SECONDS 既定1800秒）またはFirefoxがhostをkillしたとき
 *   WRITE→OFF  : port.disconnect() → Firefoxがhostをkill（家規1を手順でなくOSが強制）
 *
 * host ←→ addon プロトコル:
 *   host→addon: {t:"req", id, cmd, args} / {t:"ready", port} / {t:"cfg", writeTimeoutSec}
 *   addon→host: {t:"resp", id, ok:bool, result|error, errorCode?, rawCause?}
 *               （大容量もこの1形。host側の32MBフレーム上限が防衛）
 *               / {t:"mode", v:"read"|"write"}
 *               / {t:"capabilities", dataCollection:[...], storageAreas:[...]}（B2/C3/C4: 同意状態）
 *
 * ガード（仕様書v1.1 §3。純関数は guards.js＝rinkaGuards。Node側テスト対象）:
 *   一次mode  : このファイル。rinkaGuards.WRITE_CMDS は mode==="write" でなければ拒否
 *   対象ガード: WRITE区間中にrinka自身がopen_tabした自開タブ（selfTabs）＋
 *               WRITE突入時のアクティブタブ1枚（entryActiveTabId）のみ書込み可。
 *               activate_tab は全タブ可だが対象集合を拡張しない。open_tabは自開タブになるので対象ガード外
 *   origin固定: 突入時タブ（entryActiveTabId）はWRITE突入時のorigin（entryActiveTabOrigin）に固定。
 *               書込み時点でタブが別originへ遷移していれば拒否（仕様会議第3回 会議決定2）。
 *               自開タブはrinka自身が遷移先を選ぶため脅威モデルが違い対象外
 *   固定リミッタ: 書込み対象タブのURLはhttp/httpsのみ（about:/file:/chrome:/moz-extension:/
 *               data:/javascript:/view-source: の内部ページへの書込みは固定拒否）。
 *               open/navigate のURLもhttp/httpsのみ・2048字上限
 *   sudo: password欄は RINKA_SUDO_FILL が真で、かつ RINKA_SUDO_FILL_URLS（空=全拒否・fail-closed）の
 *               境界照合（origin完全一致＋パス境界。startsWith不採用=bank.example.evil.comバイパス対策）
 *               に通るときだけin-pageで入力する。照合はrinkaGuards.sudoUrlAllowed（純関数）を
 *               backgroundが計算し、in-pageへは結果の真偽のみ渡す
 *   二次mode  : host側（tools.ts の requireWriteMode、不整合への保険）
 *   fetch_url: READ工具だが対象ガード同様に送り先originを限定（openedTabsのoriginのみ・仕様会議第5回決定4）
 *
 * page_click/page_fill/page_scroll は合成イベント（isTrusted:false）。
 * 検査するサイトは動かないことがある（既知限界として公開）。
 *
 * privateウィンドウは manifest の incognito:"not_allowed" により、このアドオンからは
 * 機械的に不可視（家規4の最強形）。履歴も history API 経由のみで生ファイルは触らない。
 */

// ページ本文は抽出時（in-page）に100k字で切る。バイト上限（RINKA_READ_MAX_BYTES）はhost側で1点強制

let port = null; // browser.runtime.Port
let live = false;
let mode = "read"; // "read" | "write" — host側modeガードと同一情報のaddon側一次
let dataCollection = []; // B2: Firefoxのoptional同意。読込失敗時も空＝拒否
let storageAreas = []; // C3/C4: local/session/cookie別同意。読込失敗時も空＝拒否
let capabilityRefreshGeneration = 0; // 古い非同期読込が新しい同意stateを上書きしないための単調generation
let writeTimeoutSec = 1800; // hostから {t:"cfg"} で上書きされる（RINKA_WRITE_TIMEOUT_SECONDS）
let writeTimer = null; // WRITE自動落ちタイマー
let selfTabs = new Set(); // WRITE区間中にrinkaがopen_tabした自開タブ
let entryActiveTabId = null; // WRITE突入時のアクティブタブ（1枚だけ特別に書込み可）
let entryActiveTabOrigin = null; // 突入時タブのorigin（null=http以外で突入＝そのタブへの書込みは不可）
let openedTabs = new Set(); // rinkaがopen_tabで開いたタブ（fetch_urlの送り先origin限定の正本・仕様会議第5回決定4。READ/WRITE区間を跨いで追跡し、extension再読込で消える=fail-closed）
let openedTabOrigins = new Map(); // tabId → open/navigate時のargs.urlのorigin（v0.4.6: open直後は遷移コミット前でt.urlがabout:blankになりoriginが取れないレース対策。記録がある自開タブのoriginのみ使う=fail-closed維持）

// ガードの純関数群（WRITE_CMDS・案内文言・msg・tabInfo・requireHttpUrl・requireHttpTab・guardWrite・
// originOf・requireEntryOrigin・sudoUrlAllowed）は guards.js の rinkaGuards にある。manifest の
// background.scripts で本ファイルより先に読み込まれ、test/run-tests.ts がNode側で直接検査する。

/** WRITE系cmdの検査に渡すaddon状態のスナップショット（guards.js純関数は外部状態を触らない）。 */
function writeState() {
  return { mode, selfTabs, entryActiveTabId, entryActiveTabOrigin };
}

/** B2: Firefoxの同意状態をhostへ通知する。portが無いOFF間は通知せず、次回readyで再読する。 */
function sendCapabilities() {
  if (port) {
    try { port.postMessage({ t: "capabilities", dataCollection: [...dataCollection], storageAreas: [...storageAreas] }); } catch { /* host落ち。onDisconnectが後処理する */ }
  }
}

async function refreshCapabilities() {
  const generation = ++capabilityRefreshGeneration;
  const nextDataCollection = await rinkaCapabilities.read(browser.permissions);
  const nextStorageAreas = await rinkaCapabilities.readStorageAreas(browser.storage);
  // 先に開始した読込が後から完了しても、新しい同意stateを古い値で上書きさせない。
  if (generation !== capabilityRefreshGeneration) return null;
  dataCollection = nextDataCollection;
  storageAreas = nextStorageAreas;
  sendCapabilities();
  return { dataCollection: [...dataCollection], storageAreas: [...storageAreas] };
}

/** 機微cmdの実行直前にも再読し、options変更の通知遅延を同意済みへ倒さない。 */
async function requireDataCollection(capability) {
  const snapshot = await refreshCapabilities();
  if (snapshot === null) throw new Error("rinka: 同意状態が更新中です。再実行してください");
  rinkaCapabilities.require(snapshot.dataCollection, capability);
}

/** C3/C4/C5: 選択areaの最新同意をin-page実行の直前に再読する。通知遅延を許可へ倒さない。 */
async function requireStorageAreaConsent(area) {
  const snapshot = await refreshCapabilities();
  if (snapshot === null) throw new Error("rinka: 同意状態が更新中です。再実行してください");
  rinkaCapabilities.requireStorageArea(snapshot.storageAreas, area);
}

/** C3/C4/C5: hostと同一の厳格な引数検査。indexeddbだけdatabase/storeを必須とし、他areaでは明示undefinedも拒否する。 */
function requireStorageArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("read_storage: 引数の形が不正です");
  const allowed = new Set(["tabId", "key", "area", "database", "store", "offset", "limit"]);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw new Error(`read_storage: 未知の引数は受付けません: ${key}`);
  }
  if (typeof args.tabId !== "number" || !Number.isInteger(args.tabId)) throw new Error("read_storage: tabIdは整数です");
  if (typeof args.key !== "string" || args.key.length === 0 || args.key.length > 200) {
    throw new Error("read_storage: keyは1〜200字の文字列です");
  }
  const area = args.area === undefined ? "local" : args.area;
  if (area !== "local" && area !== "session" && area !== "cookie" && area !== "indexeddb") {
    throw new Error("read_storage: areaはlocal・session・cookie・indexeddbです");
  }
  if (area === "cookie" && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,200}$/.test(args.key)) {
    throw new Error("read_storage: cookieのkeyは1〜200字のASCII tokenです");
  }
  const hasDatabase = Object.prototype.hasOwnProperty.call(args, "database");
  const hasStore = Object.prototype.hasOwnProperty.call(args, "store");
  const paging = rinkaGuards.hasPagingArgs(args) ? rinkaGuards.requirePaging(args) : null;
  const pagingField = paging === null ? {} : { paging };
  if (area === "indexeddb") {
    if (!hasDatabase || !hasStore || typeof args.database !== "string" || args.database.length === 0 || args.database.length > 200 ||
        typeof args.store !== "string" || args.store.length === 0 || args.store.length > 200) {
      throw new Error("read_storage: indexeddbのdatabaseとstoreは1〜200字の文字列で必須です");
    }
    return { tabId: args.tabId, key: args.key, area, database: args.database, store: args.store, ...pagingField };
  }
  if (hasDatabase || hasStore) throw new Error("read_storage: databaseとstoreはindexeddbだけに指定できます");
  return { tabId: args.tabId, key: args.key, area, ...pagingField };
}

/** C11: paging要求なのにin-page応答へpage metadataがなければhostが二重sliceするので、ここでfail-closedにする。 */
function requirePageMetadata(page, paging, label) {
  if (paging === null) return undefined;
  if (!page || typeof page !== "object" || page.offset !== paging.offset ||
      typeof page.total !== "number" || typeof page.truncated !== "boolean" ||
      !(page.nextOffset === null || typeof page.nextOffset === "number")) {
    throw new Error(label + ": paging要求に応答のpage metadataがありません");
  }
  return page;
}

/** in-page実行の共通化。scripting拒否だけを構造化し、func自身の検査errorは従来文言のまま返す。 */
async function runInPage(tabId, func, args, executionWorld) {
  let results;
  const request = { target: { tabId }, func, args };
  if (executionWorld !== undefined) request.world = executionWorld;
  try {
    results = await browser.scripting.executeScript(request);
  } catch (e) {
    let tab = null;
    try {
      tab = await browser.tabs.get(tabId);
    } catch {
      // タブ自体が消えた場合はrawCauseだけを残し、scripting errorの分類を優先する
    }
    throw rinkaErrors.classify(e, await errorContext(tab));
  }
  const r = results && results[0] && results[0].result;
  if (!r || typeof r !== "object" || r.ok !== true) {
    throw new Error(r && typeof r.error === "string" ? r.error : "in-page実行が失敗しました（詳細なし）");
  }
  return r;
}

/** error分類に必要な最小contextだけを作る。権限確認失敗時はviewerと断定しない。 */
async function errorContext(tab, fetchCause) {
  const context = {
    url: tab ? tab.url || "" : "",
    status: tab ? tab.status || "" : "",
    hostPermissionGranted: false,
  };
  try {
    context.hostPermissionGranted = await browser.permissions.contains({ origins: ["<all_urls>"] });
  } catch {
    context.hostPermissionGranted = false;
  }
  if (fetchCause !== undefined && fetchCause !== null) context.fetchCause = fetchCause;
  return context;
}

// ---- in-page関数（自己完結・外部スコープに触らない。executeScriptで直列化されて注入される） ----

function clickFunc(target) {
  try {
    let el = null;
    if (typeof target.selector === "string") {
      const hits = document.querySelectorAll(target.selector);
      if (hits.length === 0) return { ok: false, error: "click: セレクタに一致する要素がありません: " + target.selector };
      if (hits.length > 1) return { ok: false, error: "click: セレクタが複数要素に一致します（一意にしてください）: " + target.selector };
      el = hits[0];
    } else {
      el = document.elementFromPoint(target.x, target.y);
      if (!el) return { ok: false, error: "click: 座標 (" + target.x + "," + target.y + ") に要素がありません" };
    }
    let element = el.tagName ? el.tagName.toLowerCase() : "?";
    if (el.id) element += "#" + el.id;
    const rect = el.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    };
    // 合成イベント（isTrusted:false）。検査するサイトは動かないことがある（既知限界）
    try { el.dispatchEvent(new PointerEvent("pointerdown", opts)); } catch { /* PointerEvent非対応環境 */ }
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    try { el.dispatchEvent(new PointerEvent("pointerup", opts)); } catch { /* 同上 */ }
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
    return { ok: true, element };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

// sudo境界照合はbackground（rinkaGuards.sudoUrlAllowed）で済ませてあるので、ここは結果の真偽を受け取るだけ
function fillFunc(fields, sudoFill, sudoAllowed) {
  try {
    const allowedInput = { "": true, text: true, search: true, email: true, url: true, tel: true, password: true, number: true };
    // パス1: 全欄を事前検査（1欄不合格で全欄不実行）
    const targets = [];
    for (const f of fields) {
      const hits = document.querySelectorAll(f.selector);
      if (hits.length === 0) return { ok: false, error: "fill: セレクタに一致する要素がありません: " + f.selector };
      if (hits.length > 1) return { ok: false, error: "fill: セレクタが複数要素に一致します: " + f.selector };
      const el = hits[0];
      const tag = el.tagName ? el.tagName.toLowerCase() : "";
      if (tag === "input") {
        const type = el.type || "text"; // 空typeは既定text
        if (!allowedInput[type]) return { ok: false, error: "fill: このinput種別は拒否です（type=" + type + "）: " + f.selector };
        if (type === "password" && sudoFill !== true) {
          return { ok: false, error: "fill: password欄への入力はRINKA_SUDO_FILL設定で許可されたときのみ可能です" };
        }
        if (type === "password" && sudoAllowed !== true) {
          return { ok: false, error: "fill: このURLはRINKA_SUDO_FILL_URLSの境界照合に通りません（origin完全一致＋パス境界）" };
        }
      } else if (tag === "textarea" || tag === "select") {
        if (tag === "select" && !Array.from(el.options).some((o) => String(o.value) === String(f.value))) {
          return { ok: false, error: "fill: selectにこの値のoptionがありません: " + f.selector };
        }
      } else if (el.isContentEditable === true) {
        // contenteditable（contenteditable="true" または空文字。isContentEditableは継承・無効化も反映した真正値）
      } else {
        return { ok: false, error: "fill: 対象は input/textarea/select/contenteditable のみです: " + f.selector };
      }
      targets.push({ el, tag: tag === "input" ? el.type || "text" : tag, editable: el.isContentEditable === true, f });
    }
    // パス2: 実行（ここまで来たら全欄検査済み）
    const selectAllEditable = (el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = document.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
    };
    const fillEditable = (el, value) => {
      el.focus?.();
      selectAllEditable(el);
      let inserted = false;
      try { inserted = document.execCommand("insertText", false, value); } catch (e) { inserted = false; }
      if (inserted !== true) {
        // execCommand非対応環境向けフォールバック: 全選択→直接置換→合成イベントで編集を知らせる
        selectAllEditable(el);
        el.textContent = value;
        try { el.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data: value, bubbles: true })); } catch (e2) { /* InputEvent非対応環境 */ }
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    };
    const results = [];
    for (const t of targets) {
      const el = t.el;
      if (t.editable === true) {
        fillEditable(el, t.f.value);
      } else {
        el.focus?.();
        el.value = t.f.value;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      results.push({ selector: t.f.selector, valueLength: t.f.value.length });
    }
    return { ok: true, fields: results };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

function scrollFunc(direction, amount) {
  try {
    window.scrollBy(0, direction === "up" ? -amount : amount);
    return { ok: true, scrollY: window.scrollY };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

/** C1: 任意JS・任意文字列ではなく、固定13 keyのkeydown/keyupだけをactiveElementへ合成する。
 * KeyboardEventのisTrustedはfalse。page handlerは動いてもform送信・文字編集・browser既定動作を保証しない。
 */
function keyFunc(key, times) {
  try {
    const allowed = [
      "Enter", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
      "Home", "End", "PageUp", "PageDown", "Backspace", "Delete",
    ];
    if (!allowed.includes(key)) return { ok: false, error: "page_key:固定語彙外のkeyです" };
    if (typeof times !== "number" || !Number.isInteger(times) || times < 1 || times > 20) {
      return { ok: false, error: "page_key:timesは1〜20の整数です" };
    }
    const element = document.activeElement;
    if (!element || typeof element.dispatchEvent !== "function") return { ok: false, error: "page_key:activeElementがありません" };
    for (let i = 0; i < times; i += 1) {
      element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      element.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));
    }
    return { ok: true, key, times };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

// select選択肢の列挙。上限: 8select・各50option・各文字列60字（超分は「…」付きで切る。
// valueを切ったものはpage_fillのselect事前検査に通り得ないため、長い値は元のselectを絞って使う運用）
function selectsFunc(selector) {
  var MAX_SELECTS = 8;
  var MAX_OPTIONS = 50;
  var MAX_STR = 60;
  function cut(v) {
    var s = v === null || v === undefined ? "" : String(v);
    return s.length > MAX_STR ? s.slice(0, MAX_STR) + "…" : s;
  }
  try {
    var hits = Array.from(document.querySelectorAll(selector));
    var selects = hits.filter(function (el) { return el.tagName && el.tagName.toLowerCase() === "select"; });
    if (selects.length === 0) {
      return {
        ok: false,
        error:
          "selects: セレクタに一致するselect要素がありません: " + selector +
          (hits.length > 0 ? "（一致" + hits.length + "要素のうちselectは0。" : "（一致0要素。") +
          "selectを含むセレクタを指定してください）",
      };
    }
    var out = selects.slice(0, MAX_SELECTS).map(function (el, i) {
      var opts = Array.from(el.options || []);
      return {
        index: i,
        id: cut(el.id || ""),
        name: cut(el.name || ""),
        multiple: el.multiple === true,
        optionCount: opts.length,
        options: opts.slice(0, MAX_OPTIONS).map(function (o) {
          return { value: cut(o.value ?? ""), text: cut(o.text ?? ""), selected: o.selected === true };
        }),
      };
    });
    return { ok: true, selects: out };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

// 要素列挙（page_probe）。任意JSは実行せず固定欄のみ（tag/id/class/text/href/src/value/checked/矩形/中心/可視性）。
// valueはinput[type=password]では***にマスク（v0.4.6・平文は返さない）。
// 上限: 50要素・class上位5件・各文言60字。centerはpage_clickのx/yにそのまま渡せる整数。
// srcはsrc属性を持つ要素（img/script/iframe/video/audio/source/embed/track/input）のみ非null（v0.4.4）。
// checkedはinput[type=checkbox/radio]のみ真偽値、他はnull（v0.4.5・仕様会議第7回。ラジオ/チェック欄の選択状態の機械検収用）。
function probeFunc(selector, limit) {
  var MAX_STR = 60;
  var SRC_TAGS = { img: 1, script: 1, iframe: 1, video: 1, audio: 1, source: 1, embed: 1, track: 1, input: 1 };
  var CHECKED_TYPES = { checkbox: 1, radio: 1 };
  function cut(v) {
    var s = v === null || v === undefined ? "" : String(v);
    return s.length > MAX_STR ? s.slice(0, MAX_STR) + "…" : s;
  }
  try {
    var hits = Array.from(document.querySelectorAll(selector));
    var total = hits.length;
    if (total === 0) {
      return { ok: false, error: "probe: セレクタに一致する要素がありません: " + selector };
    }
    var lim = typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 50 ? limit : 20;
    var out = hits.slice(0, lim).map(function (el, i) {
      var r = el.getBoundingClientRect();
      var tag = el.tagName ? el.tagName.toLowerCase() : "";
      var classes = Array.from(el.classList || []).slice(0, 5).map(cut);
      var href = tag === "a" && typeof el.href === "string" ? cut(el.href) : null;
      var src = SRC_TAGS[tag] === 1 && typeof el.src === "string" ? cut(el.src) : null;
      // v0.4.6: input[type=password] の value は平文で返さない（***にマスク。2026-11-29 Intigriti実インシデントを受けた恒久対策）
      var isPassword = tag === "input" && String(el.type || "").toLowerCase() === "password";
      var value = (tag === "input" || tag === "textarea" || tag === "select") && typeof el.value === "string" ? (isPassword ? "***" : cut(el.value)) : null;
      var checked = tag === "input" && CHECKED_TYPES[el.type || ""] === 1 ? el.checked === true : null;
      var visible =
        r.width > 0 && r.height > 0 && (typeof el.checkVisibility === "function" ? el.checkVisibility() : el.offsetParent !== null);
      return {
        index: i,
        tag: tag,
        id: cut(el.id || ""),
        classes: classes,
        text: cut(String(el.innerText ?? "").trim()),
        href: href,
        src: src,
        value: value,
        checked: checked,
        rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        center: { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) },
        visible: visible,
      };
    });
    return { ok: true, total: total, elements: out };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

// 表構造の列挙（table_read）。上限: 8表・各表50行×30欄・thead上位30欄・各文言60字。
// rowspan/colspanは平置き（詰め直さない・既知限界）。
function tablesFunc(selector, limit) {
  var MAX_TABLES = 8;
  var MAX_ROWS = 50;
  var MAX_CELLS = 30;
  var MAX_HEADERS = 30;
  var MAX_STR = 60;
  function cut(v) {
    var s = v === null || v === undefined ? "" : String(v);
    return s.length > MAX_STR ? s.slice(0, MAX_STR) + "…" : s;
  }
  try {
    var hits = Array.from(document.querySelectorAll(selector));
    var tables = hits.filter(function (el) {
      return el.tagName && el.tagName.toLowerCase() === "table";
    });
    if (tables.length === 0) {
      return {
        ok: false,
        error:
          "tables: セレクタに一致するtable要素がありません: " + selector +
          (hits.length > 0 ? "（一致" + hits.length + "要素のうちtableは0。" : "（一致0要素。") +
          "tableを含むセレクタを指定してください）",
      };
    }
    var lim = typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= MAX_TABLES ? limit : 4;
    var out = tables.slice(0, lim).map(function (t, i) {
      var trs = Array.from(t.querySelectorAll("tr"));
      var headers = Array.from(t.querySelectorAll("thead th"))
        .slice(0, MAX_HEADERS)
        .map(function (c) {
          return cut(String(c.innerText ?? "").trim());
        });
      var rows = trs.slice(0, MAX_ROWS).map(function (tr) {
        return Array.from(tr.children)
          .slice(0, MAX_CELLS)
          .map(function (c) {
            return cut(String(c.innerText ?? "").trim());
          });
      });
      return { index: i, id: cut(t.id || ""), headers: headers, rows: rows, rowCount: trs.length };
    });
    return { ok: true, tables: out };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

// C3/C4: local/sessionStorageとdocument.cookieの読み取り（read_storage）。C5のIndexedDBは専用funcへ分離する。1つの値のみで、一覧・書込み・任意JSは行わない。
// areaはbackgroundでも検査済みだが、in-pageでも固定語彙だけを受理する。戻り値のkey/areaはbackendが要求と照合する。
// cookieはMAIN worldのdocument.cookieだけを解析する。HttpOnly・cookies API・fetch fallback・decodeは使わない。
// 同名の重複と、指定nameに=がない要素は値を一意に確定できないためfail-closedで拒否する。
// scriptingが拒否されるタブではhonest error。100k字スライスとhostのバイト上限を併用する。
function storageFunc(key, area, paging) {
  var MAX_CHARS = 100000;
  // C11: in-page関数は直列化注入なのでpageWindowへは依存せず、同じcode-point計算を内包する。
  function windowOf(text, p) {
    var chars = Array.from(text);
    var total = chars.length;
    var start = Math.min(p.offset, total);
    var remaining = p.offset < total ? total - p.offset : 0;
    var length = Math.min(p.limit, remaining);
    var truncated = start + length < total;
    return {
      text: chars.slice(start, start + length).join(""),
      page: { offset: p.offset, total: total, truncated: truncated, nextOffset: truncated ? start + length : null },
    };
  }
  try {
    var validArea = area === "local" || area === "session" || area === "cookie";
    var validKey = typeof key === "string" && key.length > 0 && key.length <= 200;
    if (area === "cookie") validKey = validKey && /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,200}$/.test(key);
    if (!validKey || !validArea) {
      return { ok: false, error: "read_storage: keyまたはareaが不正です" };
    }
    var v = null;
    if (area === "cookie") {
      var raw = document.cookie;
      if (typeof raw !== "string") return { ok: false, error: "read_storage: document.cookieを文字列として読めません" };
      var elements = raw.split(";");
      var found = false;
      for (var i = 0; i < elements.length; i += 1) {
        var element = elements[i].replace(/^[ \t]+/, "");
        if (element === "") continue;
        var eq = element.indexOf("=");
        var name = eq === -1 ? element : element.slice(0, eq);
        if (name !== key) continue;
        if (eq === -1) return { ok: false, error: "read_storage: 指定したcookie nameに=がない要素があり、値を確定できません" };
        if (found) return { ok: false, error: "read_storage: 同名cookieが重複しており、値を一意に確定できません" };
        found = true;
        v = element.slice(eq + 1);
      }
    } else {
      v = area === "session" ? window.sessionStorage.getItem(key) : window.localStorage.getItem(key);
    }
    if (v === null) {
      return {
        ok: true, key: key, area: area, value: null, exists: false, truncated: false,
        ...(paging ? { page: { offset: paging.offset, total: 0, truncated: false, nextOffset: null } } : {}),
      };
    }
    if (paging) {
      var w = windowOf(v, paging);
      return { ok: true, key: key, area: area, value: w.text, exists: true, truncated: w.page.truncated, page: w.page };
    }
    var truncated = v.length > MAX_CHARS;
    return { ok: true, key: key, area: area, value: truncated ? v.slice(0, MAX_CHARS) : v, exists: true, truncated: truncated };
  } catch (e) {
    var target = area === "cookie" ? "cookie" : area + "Storage";
    return { ok: false, error: "read_storage: " + target + " の読み取りが拒否されました（" + (e && e.message ? e.message : String(e)) + "）。タブの権限・cookie設定・コンテキストを確認してください" };
  }
}

// C5: IndexedDBの指定database/storeから1レコードだけを読む。version指定なしopen・readonly・直接openCursor(key)だけを使い、
// レコード/storeの一覧・cursor継続・getAll・書込み/削除・任意JS・fetch fallbackは行わない。開いたDBは全経路でcloseする。
async function indexedDbStorageFunc(key, database, store, paging) {
  var MAX_CHARS = 100000;
  var db = null;
  var outcome = null;
  // C11: storageFuncと同じcode-point windowを内包する（直列化注入のため外部関数へ依存しない）。
  function windowOf(text, p) {
    var chars = Array.from(text);
    var total = chars.length;
    var start = Math.min(p.offset, total);
    var remaining = p.offset < total ? total - p.offset : 0;
    var length = Math.min(p.limit, remaining);
    var truncated = start + length < total;
    return {
      text: chars.slice(start, start + length).join(""),
      page: { offset: p.offset, total: total, truncated: truncated, nextOffset: truncated ? start + length : null },
    };
  }
  function failure(message) {
    return { ok: false, error: "read_storage: IndexedDB " + message };
  }
  function success(value, exists, truncated, page) {
    return {
      ok: true, key: key, area: "indexeddb", database: database, store: store,
      value: value, exists: exists, truncated: truncated,
      ...(page === undefined ? {} : { page: page }),
    };
  }
  function absentPage() {
    return paging ? { offset: paging.offset, total: 0, truncated: false, nextOffset: null } : undefined;
  }
  function errorMessage(e) {
    return e && e.message ? e.message : String(e);
  }
  try {
    var validKey = typeof key === "string" && key.length > 0 && key.length <= 200;
    var validDatabase = typeof database === "string" && database.length > 0 && database.length <= 200;
    var validStore = typeof store === "string" && store.length > 0 && store.length <= 200;
    if (!validKey || !validDatabase || !validStore) {
      outcome = failure("key・database・storeは1〜200字の文字列で指定してください");
    } else if (typeof indexedDB === "undefined" || !indexedDB || typeof indexedDB.databases !== "function") {
      outcome = failure("databases()をこのブラウザから取得できません");
    } else {
      var infos = await indexedDB.databases();
      if (!Array.isArray(infos)) {
        outcome = failure("databases()の応答が配列ではありません");
      } else {
        var matches = [];
        for (var i = 0; i < infos.length; i += 1) {
          if (infos[i] && infos[i].name === database) matches.push(infos[i]);
        }
        if (matches.length === 0) {
          outcome = success(null, false, false, absentPage());
        } else if (matches.length !== 1) {
          outcome = failure("database名を一意に確定できません");
        } else {
          db = await new Promise(function (resolve, reject) {
            var request = null;
            var settled = false;
            try {
              request = indexedDB.open(database);
            } catch (e) {
              reject(e);
              return;
            }
            request.onupgradeneeded = function (event) {
              if (settled) return;
              settled = true;
              var upgradeDb = event && event.target ? event.target.result : null;
              if (upgradeDb) db = upgradeDb;
              var problems = [];
              try {
                var tx = event && event.transaction;
                if (tx && typeof tx.abort === "function") tx.abort();
              } catch (abortError) {
                problems.push("abort: " + errorMessage(abortError));
              }
              reject(new Error("unexpected upgrade（意図しないバージョン更新）をabortしました" + (problems.length > 0 ? "（" + problems.join(", ") + "）" : "")));
            };
            request.onerror = function (event) {
              if (settled) return;
              settled = true;
              var cause = event && event.target && event.target.error ? event.target.error : null;
              reject(new Error("openに失敗しました（" + errorMessage(cause) + "）"));
            };
            request.onsuccess = function (event) {
              if (settled) return;
              settled = true;
              var opened = event && event.target ? event.target.result : null;
              if (!opened) {
                reject(new Error("open成功応答にDBがありません"));
                return;
              }
              db = opened;
              resolve(opened);
            };
          });
          if (!db.objectStoreNames || typeof db.objectStoreNames.contains !== "function" || !db.objectStoreNames.contains(store)) {
            outcome = failure("指定したstoreが存在しないストアです: " + store);
          } else {
            var found = await new Promise(function (resolve, reject) {
              var request = null;
              try {
                var tx = db.transaction(store, "readonly");
                tx.onabort = function () {
                  reject(new Error("readonly transactionがopenCursorの応答前にabortされました"));
                };
                request = tx.objectStore(store).openCursor(key);
              } catch (e) {
                reject(e);
                return;
              }
              request.onsuccess = function (event) {
                var cursor = event && event.target ? event.target.result : null;
                if (!cursor) {
                  resolve({ exists: false, value: null });
                  return;
                }
                resolve({ exists: true, value: cursor.value });
              };
              request.onerror = function (event) {
                var cause = event && event.target && event.target.error ? event.target.error : null;
                reject(new Error("openCursor(key)に失敗しました（" + errorMessage(cause) + "）"));
              };
            });
            if (!found.exists) {
              outcome = success(null, false, false, absentPage());
            } else {
              var serialized = null;
              if (typeof found.value === "string") {
                serialized = found.value;
              } else {
                serialized = JSON.stringify(found.value);
                if (serialized === undefined) {
                  outcome = failure("保存値がundefined等で、JSON文字列へ直列化できません");
                }
              }
              if (serialized !== undefined && serialized !== null) {
                if (paging) {
                  var w = windowOf(serialized, paging);
                  outcome = success(w.text, true, w.page.truncated, w.page);
                } else {
                  var truncated = serialized.length > MAX_CHARS;
                  outcome = success(truncated ? serialized.slice(0, MAX_CHARS) : serialized, true, truncated);
                }
              }
            }
          }
        }
      }
    }
  } catch (e) {
    outcome = failure("読み取りが拒否されました（" + errorMessage(e) + "）。DB・store・タブの権限とコンテキストを確認してください");
  }
  if (db !== null) {
    try {
      db.close();
    } catch (closeError) {
      var closeMessage = "closeに失敗しました（" + errorMessage(closeError) + "）";
      outcome = outcome && outcome.ok === false ? failure(String(outcome.error) + " / " + closeMessage) : failure(closeMessage);
    }
  }
  return outcome;
}

/** C2: ページ本人のfetchだけを使う。拡張principalへのfallbackはなく、CORS/CSP/cookie規則を迂回しない。
 * 要求・応答のoriginをin-pageでも照合し、HEADでは本文を読まない。100k字スライスはnative frameの安全網で、
 * バイト上限はhost側が強制する。HTTPのokとin-page実行のokを混同しないよう、応答をvalueへ包む。
 */
async function fetchPageFunc(requestUrl, method, expectedOrigin, paging) {
  var MAX_CHARS = 100000;
  // C11: code-point windowを内包する（直列化注入のため外部関数へ依存しない）。
  function windowOf(text, p) {
    var chars = Array.from(text);
    var total = chars.length;
    var start = Math.min(p.offset, total);
    var remaining = p.offset < total ? total - p.offset : 0;
    var length = Math.min(p.limit, remaining);
    var truncated = start + length < total;
    return {
      text: chars.slice(start, start + length).join(""),
      page: { offset: p.offset, total: total, truncated: truncated, nextOffset: truncated ? start + length : null },
    };
  }
  try {
    var request = new URL(requestUrl);
    if ((request.protocol !== "https:" && request.protocol !== "http:") || request.username !== "" || request.password !== "") {
      return { ok: false, error: "fetch_page: userinfoを含まない絶対http(s) URLだけを受付けます" };
    }
    if ((method !== "GET" && method !== "HEAD") || request.origin !== location.origin || request.origin !== expectedOrigin) {
      return { ok: false, error: "fetch_page: 要求methodまたはoriginが対象タブと一致しません" };
    }
    var response = await fetch(request.href, { method: method, credentials: "include", redirect: "error" });
    var responseUrl = new URL(response.url);
    if ((responseUrl.protocol !== "https:" && responseUrl.protocol !== "http:") || responseUrl.username !== "" || responseUrl.password !== "" || responseUrl.origin !== location.origin || responseUrl.origin !== expectedOrigin) {
      return { ok: false, error: "fetch_page: 応答URLのoriginが対象タブと一致しません" };
    }
    var body = "";
    var page;
    if (method !== "HEAD") {
      body = await response.text();
      if (paging) {
        var w = windowOf(body, paging);
        body = w.text;
        page = w.page;
      } else if (body.length > MAX_CHARS) {
        body = body.slice(0, MAX_CHARS);
      }
    } else if (paging) {
      page = { offset: paging.offset, total: 0, truncated: false, nextOffset: null };
    }
    return {
      ok: true,
      value: {
        responseUrl: response.url,
        status: response.status,
        ok: response.ok,
        contentType: response.headers.get("content-type") || "",
        body: body,
        ...(page === undefined ? {} : { page: page }),
      },
    };
  } catch (e) {
    return { ok: false, error: "fetch_page: ページ本人のfetchが失敗しました（" + (e && e.message ? e.message : String(e)) + "）" };
  }
}

// ---- cmdハンドラ（READ系11 + WRITE系11。READ系はREAD/WRITE両状態で可） ----

async function handleReq(m) {
  const { cmd, args } = m;

  // ---- READ系（READ/WRITE両状態で可） ----
  if (cmd === "tabs/list") {
    const tabs = await browser.tabs.query({});
    return { tabs: tabs.map(tabInfo) };
  }
  if (cmd === "tabs/read") {
    const tab = await browser.tabs.get(args.tabId);
    // C11: offset/limitがあるときだけcode-point paging。旧hostのdirect callは従来の100k UTF-16 sliceのまま。
    const paging = rinkaGuards.hasPagingArgs(args) ? rinkaGuards.requirePaging(args) : null;
    let text;
    let via;
    let page;
    let results = null;
    let e = null;
    try {
      results = await browser.scripting.executeScript({
        target: { tabId: args.tabId },
        // C11: 注入関数も自己完結させる（外部のpageWindowを参照させない）。paging未指定なら旧戻り値（文字列）。
        func: (p) => {
          const el = document.body;
          const full = el ? el.innerText : "";
          if (!p) return full.length > 100000 ? full.slice(0, 100000) : full;
          const chars = Array.from(full);
          const total = chars.length;
          const start = Math.min(p.offset, total);
          const remaining = p.offset < total ? total - p.offset : 0;
          const length = Math.min(p.limit, remaining);
          const truncated = start + length < total;
          return {
            text: chars.slice(start, start + length).join(""),
            page: { offset: p.offset, total, truncated, nextOffset: truncated ? start + length : null },
          };
        },
        ...(paging === null ? {} : { args: [paging] }),
      });
    } catch (err) {
      e = err;
    }
    if (e === null) {
      // 応答shapeの検査エラーはfetchフォールバックへ飲み込ませない（fail-closed）。
      const extracted = results && results[0] ? results[0].result : undefined;
      if (paging === null) {
        text = typeof extracted === "string" ? extracted : "";
      } else {
        if (!extracted || typeof extracted !== "object" || typeof extracted.text !== "string") {
          throw new Error("read_tab: paging応答の形が不正です");
        }
        text = extracted.text;
        page = requirePageMetadata(extracted.page, paging, "read_tab");
      }
      via = "scripting";
    } else {
      // 仕様会議第4回・会議決定1: scripting拒否時のみfetchフォールバック。cookie込み・host権限内でブラウザ準拠。
      let fetched = null;
      let fetchErr = null;
      try {
        const resp = await fetch(tab.url, { credentials: "include" });
        if (resp.ok) {
          fetched = await resp.text();
        } else {
          fetchErr = "HTTP " + resp.status;
        }
      } catch (e2) {
        fetchErr = rinkaGuards.msg(e2);
      }
      if (fetched !== null) {
        via = "fetch";
        if (paging === null) {
          text = fetched.length > 100000 ? fetched.slice(0, 100000) : fetched;
        } else {
          const w = rinkaGuards.pageWindow(fetched, paging);
          text = w.text;
          page = w.page;
        }
      } else {
        // loading→viewer→permissionがfetch失敗より優先。それ以外だけFETCH_FAILEDにする。
        throw rinkaErrors.classify(e, await errorContext(tab, fetchErr ?? "fetch failed"));
      }
    }
    return { tab: rinkaGuards.tabInfo(tab), text, via, ...(page === undefined ? {} : { page }) };
  }
  if (cmd === "tabs/capture") {
    if (typeof browser.tabs.captureTab !== "function") {
      // Firefox MV3は host権限が許可されるまで captureTab をAPIに生やさない（2026-11-22 実機で確認）
      throw rinkaErrors.makeError("HOST_PERMISSION_DENIED", "screenshot: <all_urls> host permission is not granted");
    }
    const tab = await browser.tabs.get(args.tabId);
    let dataUrl;
    try {
      dataUrl = await browser.tabs.captureTab(args.tabId);
    } catch (e) {
      throw rinkaErrors.classify(e, await errorContext(tab));
    }
    const b64 = String(dataUrl).split(",")[1] ?? "";
    if (b64 === "") throw rinkaErrors.makeError("INJECTION_FAILED", "screenshot: empty capture result");
    return { tab: rinkaGuards.tabInfo(tab), base64: b64 };
  }
  if (cmd === "history/search") {
    const items = await browser.history.search({
      text: args.query,
      startTime: 0,
      maxResults: Math.min(args.limit, 1000),
    });
    const rows = items.map((it) => ({
      url: it.url ?? "",
      title: it.title ?? "",
      visitCount: it.visitCount ?? 0,
      lastVisit: typeof it.lastVisitTime === "number" ? new Date(it.lastVisitTime).toISOString() : null,
    }));
    rows.sort((a, b) => (b.lastVisit ?? "").localeCompare(a.lastVisit ?? ""));
    return { rows };
  }
  if (cmd === "selects/list") {
    const tab = await browser.tabs.get(args.tabId);
    const r = await runInPage(args.tabId, selectsFunc, [args.selector]);
    return { tab: rinkaGuards.tabInfo(tab), selects: r.selects };
  }
  if (cmd === "probe/list") {
    const tab = await browser.tabs.get(args.tabId);
    const r = await runInPage(args.tabId, probeFunc, [args.selector, args.limit ?? 20]);
    return { tab: rinkaGuards.tabInfo(tab), total: r.total, elements: r.elements };
  }
  if (cmd === "tables/list") {
    const tab = await browser.tabs.get(args.tabId);
    const r = await runInPage(args.tabId, tablesFunc, [args.selector, args.limit ?? 4]);
    return { tab: rinkaGuards.tabInfo(tab), tables: r.tables };
  }
  if (cmd === "page/fetch") {
    // C2: hostも同意を強制するが、addonがin-page実行の直前にもFirefoxの最新同意を再読する。
    const tab = await browser.tabs.get(args.tabId);
    const pageArgs = rinkaGuards.requirePageFetchArgs(args, tab.url ?? "");
    await requireDataCollection("authenticationInfo");
    const expectedOrigin = rinkaGuards.originOf(tab.url ?? "");
    if (expectedOrigin === null) throw new Error("fetch_page: 対象タブのoriginを確定できません");
    // MAIN worldを明示し、拡張principalのfetchへ取り違えない。page自身のCORS/CSP/cookie規則をそのまま適用する。
    const paging = pageArgs.paging ?? null;
    const r = await runInPage(pageArgs.tabId, fetchPageFunc, [pageArgs.url, pageArgs.method, expectedOrigin, paging], "MAIN");
    const value = r.value;
    if (!value || typeof value !== "object" || rinkaGuards.originOf(value.responseUrl) !== expectedOrigin) {
      throw new Error("fetch_page: 応答originをaddonで照合できません");
    }
    const page = requirePageMetadata(value.page, paging, "fetch_page");
    return {
      tab: rinkaGuards.tabInfo(tab),
      url: pageArgs.url,
      method: pageArgs.method,
      responseUrl: value.responseUrl,
      status: value.status,
      ok: value.ok,
      contentType: value.contentType,
      body: value.body,
      ...(page === undefined ? {} : { page }),
    };
  }
  if (cmd === "storage/get") {
    // C3/C4/C5: 引数検査→対象tab取得→選択areaの同意再読→MAIN world実行の順。同意取消しは実行前に止まる。
    const storageArgs = requireStorageArgs(args);
    const tab = await browser.tabs.get(storageArgs.tabId);
    await requireStorageAreaConsent(storageArgs.area);
    const indexed = storageArgs.area === "indexeddb";
    const paging = storageArgs.paging ?? null;
    const r = indexed
      ? await runInPage(storageArgs.tabId, indexedDbStorageFunc, [storageArgs.key, storageArgs.database, storageArgs.store, paging], "MAIN")
      : await runInPage(storageArgs.tabId, storageFunc, [storageArgs.key, storageArgs.area, paging], "MAIN");
    const locatorMismatch = indexed
      ? r.database !== storageArgs.database || r.store !== storageArgs.store
      : Object.prototype.hasOwnProperty.call(r, "database") || Object.prototype.hasOwnProperty.call(r, "store");
    if (r.key !== storageArgs.key || r.area !== storageArgs.area || locatorMismatch || typeof r.value !== "string" && r.value !== null || typeof r.exists !== "boolean" || typeof r.truncated !== "boolean") {
      throw new Error("read_storage: in-page応答が要求と一致しません");
    }
    if (r.exists === false && (r.value !== null || r.truncated) || r.exists === true && typeof r.value !== "string") {
      throw new Error("read_storage: in-page応答のexists/value/truncatedが矛盾しています");
    }
    const page = requirePageMetadata(r.page, paging, "read_storage");
    return {
      tab: rinkaGuards.tabInfo(tab),
      key: storageArgs.key,
      area: storageArgs.area,
      ...(indexed ? { database: storageArgs.database, store: storageArgs.store } : {}),
      value: r.value,
      exists: r.exists,
      truncated: r.truncated,
      ...(page === undefined ? {} : { page }),
    };
  }
  if (cmd === "tabs/wait") {
    // 条件待ち（urlContains/textContains の先着・500ms間隔でpoll）。host側で検査済みだが
    // 念のため文字列でない条件は無視し、両方なしなら即タイムアウト扱いで返す（matched=nullは継続判断を呼び出し側に委ねる）
    const urlContains = typeof args.urlContains === "string" ? args.urlContains : null;
    const textContains = typeof args.textContains === "string" ? args.textContains : null;
    const timeoutSec =
      typeof args.timeoutSec === "number" && Number.isInteger(args.timeoutSec) && args.timeoutSec >= 1 && args.timeoutSec <= 10
        ? args.timeoutSec
        : 5;
    const start = Date.now();
    const deadline = start + timeoutSec * 1000;
    if (urlContains === null && textContains === null) {
      const tab = await browser.tabs.get(args.tabId);
      return { tab: rinkaGuards.tabInfo(tab), matched: null, elapsedMs: 0 };
    }
    while (Date.now() < deadline) {
      const tab = await browser.tabs.get(args.tabId);
      if (urlContains !== null && (tab.url ?? "").includes(urlContains)) {
        return { tab: rinkaGuards.tabInfo(tab), matched: "url", elapsedMs: Date.now() - start };
      }
      if (textContains !== null) {
        let found = false;
        try {
          const results = await browser.scripting.executeScript({
            target: { tabId: args.tabId },
            func: (q) => (document.body ? document.body.innerText.includes(q) : false),
            args: [textContains],
          });
          found = results && results[0] && results[0].result === true;
        } catch (e) {
          throw rinkaErrors.classify(e, await errorContext(tab));
        }
        if (found) {
          return { tab: rinkaGuards.tabInfo(tab), matched: "text", elapsedMs: Date.now() - start };
        }
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    const tab = await browser.tabs.get(args.tabId);
    return { tab: rinkaGuards.tabInfo(tab), matched: null, elapsedMs: Date.now() - start };
  }

  if (cmd === "net/fetch") {
    // READ系（仕様会議第5回・決定3: GET/HEADのみ・決定4: 送り先originはrinka自開タブと同一origin限定）
    // C11: paging引数はfetchへ行く前に検証する（不正値で副作用のある要求を飛ばさない）
    const paging = rinkaGuards.hasPagingArgs(args) ? rinkaGuards.requirePaging(args) : null;
    rinkaGuards.requireHttpUrl(args.url);
    const method = args.method === "HEAD" ? "HEAD" : "GET";
    const headers = rinkaGuards.fetchHeaders(args.headers);
    // B2: header名だけをcase-insensitiveに見て、値は検査・記録しない。通常headerは従来通り。
    if (headers.some((h) => h.name.toLowerCase() === "authorization")) {
      await requireDataCollection("authenticationInfo");
    }
    const tabs = await browser.tabs.query({});
    const origins = [];
    for (const t of tabs) {
      if (openedTabs.has(t.id)) {
        // v0.4.6: 遷移コミット前（about:blank等）はopen/navigate時に記録したoriginへフォールバック
        const o = rinkaGuards.originOf(t.url ?? "") ?? openedTabOrigins.get(t.id) ?? null;
        if (o !== null) origins.push(o);
      }
    }
    rinkaGuards.requireFetchOrigin(args.url, origins);
    const headerMap = {};
    for (const h of headers) headerMap[h.name] = h.value;
    let resp;
    try {
      resp = await fetch(args.url, { method, headers: headerMap, credentials: "include" });
    } catch (e) {
      throw rinkaErrors.makeError("FETCH_FAILED", rinkaGuards.msg(e));
    }
    let body = "";
    if (method !== "HEAD") {
      try {
        body = await resp.text();
      } catch {
        body = ""; // 本文読込失敗でもstatus等は返す（本文なし）
      }
    }
    // C11: offset/limitがあるときだけcode-point paging＋page metadata。旧hostのdirect callは従来の100k字安全網のまま。
    if (paging !== null) {
      const w = rinkaGuards.pageWindow(body, paging);
      return {
        status: resp.status,
        ok: resp.ok,
        contentType: resp.headers.get("content-type") ?? "",
        body: w.text,
        page: w.page,
      };
    }
    return {
      status: resp.status,
      ok: resp.ok,
      contentType: resp.headers.get("content-type") ?? "",
      // host側でバイト上限（RINKA_READ_MAX_BYTES）を強制。ここではnative messaging枠の安全網として100k字で切る（read_tabと同一）
      body: body.length > 100000 ? body.slice(0, 100000) : body,
    };
  }

  // C10: 操作直後のtabをもう1回取得する。loadingはpending、complete＋URL変化だけをcommittedとし、
  // same-URL completeや取得失敗を成功へ偽装しない。後取得失敗はnull＋unknownでfail-closedに返す。
async function operationNavigation(tab, tabId) {
  const before = rinkaGuards.tabInfo(tab);
  let after;
  try {
    after = await browser.tabs.get(tabId);
  } catch {
    return { tab: before, tabAfter: null, navigation: "unknown" };
  }
  const afterInfo = rinkaGuards.tabInfo(after);
  let navigation = "unknown";
  if (after.status === "loading") navigation = "pending";
  else if (after.status === "complete" && afterInfo.url !== before.url) navigation = "committed";
  return { tab: before, tabAfter: afterInfo, navigation };
}

  // ---- WRITE系（一次modeガード＋対象ガード＋固定リミッタ） ----
  if (cmd === "tabs/open") {
    rinkaGuards.guardWrite(cmd, args, writeState());
    rinkaGuards.requireHttpUrl(args.url);
    const active = args.active !== false; // 既定true
    const tab = await browser.tabs.create({ url: args.url, active });
    selfTabs.add(tab.id); // 開いた瞬間に自開タブ＝書込み対象になる
    openedTabs.add(tab.id); // fetch_urlの送り先origin限定（仕様会議第5回・決定4）の正本にも加える
    openedTabOrigins.set(tab.id, rinkaGuards.originOf(args.url)); // v0.4.6: 開いた瞬間のURLのoriginを記録（about:blankレース対策。args.urlはrequireHttpUrl済みでoriginは必ず取れる）
    const info = rinkaGuards.tabInfo(tab);
    // Firefox既知挙動（MDN記載・2026-11-22実機で確認）: tabs.create 直後の Tab.url は遷移コミット前なので
    // about:blankを返す。open_tabのresp/監査の正本は「開こうとしたURL」。実コミット状態はlist_tabsで観察する
    if (info.url === "" || info.url === "about:blank") info.url = args.url;
    return { tab: info };
  }
  if (cmd === "tabs/close") {
    rinkaGuards.guardWrite(cmd, args, writeState());
    const tab = await browser.tabs.get(args.tabId); // 実行前採取（close後は二度と取れない。監査の正本）
    rinkaGuards.requireEntryOrigin(args.tabId, tab.url, writeState()); // 突入時タブはorigin固定の対象
    await browser.tabs.remove(args.tabId);
    selfTabs.delete(args.tabId);
    openedTabs.delete(args.tabId);
    openedTabOrigins.delete(args.tabId);
    return { tab: rinkaGuards.tabInfo(tab) };
  }
  if (cmd === "tabs/activate") {
    rinkaGuards.guardWrite(cmd, args, writeState()); // 対象ガード外: 全タブ切り替え可。ただし対象集合は広げない
    const tab = await browser.tabs.get(args.tabId);
    await browser.tabs.update(args.tabId, { active: true });
    return { tab: rinkaGuards.tabInfo(tab) };
  }
  if (cmd === "tabs/navigate") {
    rinkaGuards.guardWrite(cmd, args, writeState());
    rinkaGuards.requireHttpUrl(args.url);
    const tab = await browser.tabs.get(args.tabId);
    rinkaGuards.requireHttpTab(tab);
    rinkaGuards.requireEntryOrigin(args.tabId, tab.url, writeState());
    await browser.tabs.update(args.tabId, { url: args.url });
    if (openedTabs.has(args.tabId)) openedTabOrigins.set(args.tabId, rinkaGuards.originOf(args.url)); // v0.4.6: 自開タブの遷移先originを記録し直す
    return operationNavigation(tab, args.tabId);
  }
  if (cmd === "tabs/reload") {
    rinkaGuards.guardWrite(cmd, args, writeState());
    const tab = await browser.tabs.get(args.tabId);
    rinkaGuards.requireHttpTab(tab);
    rinkaGuards.requireEntryOrigin(args.tabId, tab.url, writeState());
    await browser.tabs.reload(args.tabId, { bypassCache: args.bypassCache === true });
    return operationNavigation(tab, args.tabId);
  }
  if (cmd === "tabs/back" || cmd === "tabs/forward") {
    rinkaGuards.guardWrite(cmd, args, writeState());
    const tab = await browser.tabs.get(args.tabId);
    rinkaGuards.requireHttpTab(tab);
    rinkaGuards.requireEntryOrigin(args.tabId, tab.url, writeState());
    await runInPage(args.tabId, cmd === "tabs/back" ? () => { history.back(); return { ok: true }; } : () => { history.forward(); return { ok: true }; }, []);
    return operationNavigation(tab, args.tabId);
  }
  if (cmd === "page/click") {
    rinkaGuards.guardWrite(cmd, args, writeState());
    const tab = await browser.tabs.get(args.tabId);
    rinkaGuards.requireHttpTab(tab);
    rinkaGuards.requireEntryOrigin(args.tabId, tab.url, writeState());
    const target = typeof args.selector === "string" ? { selector: args.selector } : { x: args.x, y: args.y };
    const r = await runInPage(args.tabId, clickFunc, [target]);
    const operation = await operationNavigation(tab, args.tabId);
    return { ...operation, element: r.element };
  }
  if (cmd === "page/fill") {
    rinkaGuards.guardWrite(cmd, args, writeState());
    // B2: hostがselectorからpassword欄を確実に判定できないため、fill全体をopt-inにする。
    await requireDataCollection("personallyIdentifyingInfo");
    if (args.sudoFill === true) await requireDataCollection("authenticationInfo");
    const tab = await browser.tabs.get(args.tabId);
    rinkaGuards.requireHttpTab(tab);
    rinkaGuards.requireEntryOrigin(args.tabId, tab.url, writeState());
    // sudo境界照合はbackground（rinkaGuards.sudoUrlAllowed純関数）で計算し、in-pageへは結果の真偽のみ渡す
    const sudoAllowed = rinkaGuards.sudoUrlAllowed(tab.url ?? "", Array.isArray(args.sudoFillUrls) ? args.sudoFillUrls : []);
    const r = await runInPage(args.tabId, fillFunc, [
      args.fields,
      args.sudoFill === true,
      sudoAllowed,
    ]);
    const operation = await operationNavigation(tab, args.tabId);
    return { ...operation, fields: r.fields };
  }
  if (cmd === "page/scroll") {
    rinkaGuards.guardWrite(cmd, args, writeState());
    const tab = await browser.tabs.get(args.tabId);
    rinkaGuards.requireHttpTab(tab);
    rinkaGuards.requireEntryOrigin(args.tabId, tab.url, writeState());
    const r = await runInPage(args.tabId, scrollFunc, [args.direction, args.amount]);
    const operation = await operationNavigation(tab, args.tabId);
    return { ...operation, scrollY: r.scrollY };
  }
  if (cmd === "page/key") {
    rinkaGuards.guardWrite(cmd, args, writeState());
    const keyArgs = rinkaGuards.requirePageKeyArgs(args);
    const tab = await browser.tabs.get(keyArgs.tabId);
    rinkaGuards.requireHttpTab(tab);
    rinkaGuards.requireEntryOrigin(keyArgs.tabId, tab.url, writeState());
    const r = await runInPage(keyArgs.tabId, keyFunc, [keyArgs.key, keyArgs.times]);
    const operation = await operationNavigation(tab, keyArgs.tabId);
    return { ...operation, key: r.key, times: r.times };
  }

  throw new Error(`未知のcmd: ${cmd}`);
}

// ---- 状態とバッジ ----

function setBadge(state) {
  if (state === "write") {
    browser.action.setBadgeText({ text: "W" });
    browser.action.setBadgeBackgroundColor({ color: "#b91c1c" });
    return;
  }
  browser.action.setBadgeText({ text: state === "read" ? "ON" : "" });
  if (state === "read") browser.action.setBadgeBackgroundColor({ color: "#b45309" });
}

function sendMode(v) {
  if (port) {
    try { port.postMessage({ t: "mode", v }); } catch { /* host落ち。onDisconnectが後処理する */ }
  }
}

function resetWriteTimer() {
  if (writeTimer !== null) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  if (mode === "write") {
    writeTimer = setTimeout(exitWriteToRead, writeTimeoutSec * 1000); // 書込みcmd毎にリセット
  }
}

/** WRITE→READ（自動落ち・host死亡時共通）。対象集合を消すので以後の書込みは自開タブも不可になる。 */
function exitWriteToRead() {
  mode = "read";
  if (writeTimer !== null) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  selfTabs.clear();
  entryActiveTabId = null;
  entryActiveTabOrigin = null; // origin固定も突入情報ごと消す
  setBadge("read");
  sendMode("read");
}

async function enterWrite() {
  selfTabs.clear();
  entryActiveTabId = null;
  entryActiveTabOrigin = null;
  try {
    const tabs = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    if (tabs.length > 0) {
      entryActiveTabId = tabs[0].id; // 1枚だけ特別に書込み可
      entryActiveTabOrigin = rinkaGuards.originOf(tabs[0].url ?? ""); // 突入時タブはこのoriginに固定（仕様会議第3回 会議決定2）
    }
  } catch {
    // 取れなければ対象はrinka自開タブのみ（安全側）
  }
  mode = "write";
  setBadge("write");
  sendMode("write");
  resetWriteTimer();
}

async function onPortMessage(m) {
  if (!m || typeof m !== "object") return;
  if (m.t === "ready") {
    live = true;
    setBadge(mode === "write" ? "write" : "read");
    await refreshCapabilities();
    return;
  }
  if (m.t === "cfg") {
    // hostからのWRITE自動落ち設定（RINKA_WRITE_TIMEOUT_SECONDS。host側で1〜86400に検査済み。防御クランプ）
    if (typeof m.writeTimeoutSec === "number" && Number.isInteger(m.writeTimeoutSec) && m.writeTimeoutSec >= 1 && m.writeTimeoutSec <= 86400) {
      writeTimeoutSec = m.writeTimeoutSec;
    }
    if (mode === "write") resetWriteTimer();
    return;
  }
  if (m.t === "req") {
    const isWriteCmd = rinkaGuards.WRITE_CMDS.has(m.cmd);
    try {
      if (isWriteCmd && mode !== "write") {
        // 一次modeガード。ここを通らない書込みcmdはない
        throw new Error(rinkaGuards.WRITE_MODE_GUIDE);
      }
      const result = await handleReq(m); // 内部でもう一度mode/対象/リミッタを検査（二重だが独立に安全）
      port.postMessage({ t: "resp", id: m.id, ok: true, result });
    } catch (e) {
      port.postMessage({ t: "resp", id: m.id, ok: false, ...rinkaErrors.serialize(e) });
    }
    // 書込みcmd毎に自動落ちタイマーをリセット（成否を問わず。呼び出しがある＝使っている）
    if (isWriteCmd) resetWriteTimer();
  }
}

function onDisconnect() {
  port = null;
  live = false;
  capabilityRefreshGeneration += 1; // OFF後の遅延読込を無効化する
  dataCollection = [];
  storageAreas = [];
  // hostプロセスはFirefoxにkillされる。WRITE状態なら二次的な落下処理（状態のみ初期化）
  mode = "read";
  if (writeTimer !== null) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  selfTabs.clear();
  openedTabOrigins.clear();
  entryActiveTabId = null;
  entryActiveTabOrigin = null;
  setBadge(false);
}

browser.tabs.onRemoved.addListener((tabId) => {
  openedTabs.delete(tabId); // 自開タブがユーザー側で閉じられたらorigin正本からも外す
  openedTabOrigins.delete(tabId);
});

// B2: options pageとFirefox設定の両方からの変更を、hostへ即時反映する。
browser.runtime.onMessage.addListener((m) => {
  if (m && typeof m === "object" && m.t === "capabilities/refresh") void refreshCapabilities();
});
browser.permissions.onAdded.addListener(() => { void refreshCapabilities(); });
browser.permissions.onRemoved.addListener(() => { void refreshCapabilities(); });
if (browser.storage && browser.storage.onChanged) {
  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes && Object.values(rinkaCapabilities.STORAGE_KEYS).some((key) => changes[key])) {
      void refreshCapabilities();
    }
  });
}

browser.action.onClicked.addListener(async () => {
  if (port) {
    if (mode === "read") {
      // READ→WRITE: 対象ガード初期化（WRITE突入時のアクティブタブ1枚のみ書込み可になる）
      await enterWrite();
      return;
    }
    // WRITE→OFF: Firefoxがhostプロセスをkillし、HTTPリスナーは消滅する
    port.disconnect();
    onDisconnect();
    return;
  }
  // OFF→READ: Firefoxがnative hostをspawnする
  port = browser.runtime.connectNative("rinka");
  port.onMessage.addListener(onPortMessage);
  port.onDisconnect.addListener(onDisconnect);
});
