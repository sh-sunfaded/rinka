/**
 * rinka extension/page-functions.js: executeScriptで注入する固定関数群。
 * classic scriptとしてbackground.jsより先に読み込む。各関数は自己完結し、外部scopeへ依存しない。
 */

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

