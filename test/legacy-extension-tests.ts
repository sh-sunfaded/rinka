/**
 * rinka test/legacy-extension-tests.ts: 保持する拡張JavaScriptの登録module。
 */

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildExtensionXpi, readCentralDirectory } from "../tools/build-xpi.ts";
import { isRecord } from "./helpers/common.ts";
import { loadExtensionGlobal, loadHostFunction } from "./helpers/vm-loader.ts";
import { ROOT, tmp, fail, expectString, expectNumber, expectRecord, expectArray } from "./helpers/extension-context.ts";

export const registerLegacyExtensionTests = (): void => {
  // ============ 11. guards.js（拡張側ガードの純関数・Node側テスト基盤・仕様会議第3回 P2/P3/会議決定2） ============

  const guardsSrc = readFileSync(join(ROOT, "extension", "guards.js"), "utf8");

  /** guards.js（classic script）をNodeで読み込んでrinkaGuards表を返す。純関数のみなので外部依存なし。 */
  const loadGuards = (): Record<string, unknown> => {
    const raw = loadExtensionGlobal(ROOT, "guards.js", "rinkaGuards");
    if (!isRecord(raw)) throw fail("rinkaGuards");
    return raw;
  };

  /** unknownの関数欄を実呼び出し可能な形に絞る（as断言不使用規約）。 */
  const expectFn = (v: unknown, what: string): ((...a: unknown[]) => unknown) => {
    if (typeof v !== "function") throw fail(what);
    return v;
  };

  const GUARDS = loadGuards();
  const gMsg = expectFn(GUARDS.msg, "msg");
  const gTabInfo = expectFn(GUARDS.tabInfo, "tabInfo");
  const gRequireHttpUrl = expectFn(GUARDS.requireHttpUrl, "requireHttpUrl");
  const gRequireHttpTab = expectFn(GUARDS.requireHttpTab, "requireHttpTab");
  const gGuardWrite = expectFn(GUARDS.guardWrite, "guardWrite");
  const gOriginOf = expectFn(GUARDS.originOf, "originOf");
  const gRequireEntryOrigin = expectFn(GUARDS.requireEntryOrigin, "requireEntryOrigin");
  const gSudoUrlAllowed = expectFn(GUARDS.sudoUrlAllowed, "sudoUrlAllowed");
  const gFetchHeaders = expectFn(GUARDS.fetchHeaders, "fetchHeaders");
  const gRequireFetchOrigin = expectFn(GUARDS.requireFetchOrigin, "requireFetchOrigin");

  /** guardWrite/requireEntryOriginに渡すaddon状態（guards.js純関数は外部状態を触らないので引数で渡す）。 */
  const gState = (mode: string, selfTabs: number[], entryId: number | null, entryOrigin: string | null): Record<string, unknown> => ({
    mode,
    selfTabs: new Set(selfTabs),
    entryActiveTabId: entryId,
    entryActiveTabOrigin: entryOrigin,
  });

  test("guards: API面（純関数群の一括公開・browser API不使用・importなし・決定的）", () => {
    for (const k of ["WRITE_CMDS", "WRITE_MODE_GUIDE", "TARGET_GUIDE", "ENTRY_ORIGIN_GUIDE", "FETCH_ORIGIN_GUIDE", "msg", "tabInfo", "requireHttpUrl", "requireHttpTab", "guardWrite", "originOf", "requireEntryOrigin", "sudoUrlAllowed", "fetchHeaders", "requireFetchOrigin", "requirePageKeyArgs", "requirePageFetchArgs"]) {
      assert.ok(k in GUARDS, `rinkaGuardsが ${k} を持つこと`);
    }
    const cmds: unknown = GUARDS.WRITE_CMDS;
    if (!(cmds instanceof Set)) throw fail("WRITE_CMDS");
    assert.equal(cmds.size, 11, "WRITE_CMDSは11 cmd");
    assert.ok(cmds.has("page/fill") && cmds.has("tabs/open") && cmds.has("page/key"));
    assert.ok(guardsSrc.includes("globalThis.rinkaGuards"), "globalThisへの一括公開がある");
    assert.ok(!guardsSrc.includes("browser."), "browser APIを触らない純関数のみ");
    assert.ok(!/^import /m.test(guardsSrc), "依存ゼロ（importしない）");
  });

  test("guards: guardWrite : modeガード（READではWRITE_CMDS全cmdがWRITE案内文言で拒否）", () => {
    const cmds: unknown = GUARDS.WRITE_CMDS;
    if (!(cmds instanceof Set)) throw fail("WRITE_CMDS");
    for (const cmd of cmds) {
      assert.throws(() => gGuardWrite(cmd, { tabId: 1 }, gState("read", [], 1, null)), /WRITE状態でのみ/, String(cmd));
    }
    const write = gState("write", [], null, null);
    assert.doesNotThrow(() => gGuardWrite("tabs/open", {}, write), "WRITE時のopenはtabId不要");
    assert.doesNotThrow(() => gGuardWrite("tabs/activate", { tabId: 99 }, write), "WRITE時のactivateはtabIdが対象外でも可");
  });

  test("guards: guardWrite : 対象ガード（tabId検査・自開タブと突入時タブは許可・対象外は拒否）", () => {
    const s = gState("write", [7, 8], 3, "https://bank.example");
    assert.throws(() => gGuardWrite("page/click", {}, s), /tabId は整数/);
    assert.throws(() => gGuardWrite("page/click", { tabId: 1.5 }, s), /tabId は整数/);
    assert.throws(() => gGuardWrite("page/click", { tabId: "3" }, s), /tabId は整数/);
    assert.throws(() => gGuardWrite("page/click", { tabId: 99 }, s), /対象タブは書込み許可集合の外/);
    assert.doesNotThrow(() => gGuardWrite("page/click", { tabId: 7 }, s), "自開タブは書込み可");
    assert.doesNotThrow(() => gGuardWrite("page/fill", { tabId: 3 }, s), "突入時タブは書込み可");
  });

  test("guards: requireHttpUrl : http/https通過・2048上限・それ以外は拒否", () => {
    assert.equal(gRequireHttpUrl("https://example.com/", undefined), "https://example.com/");
    assert.equal(gRequireHttpUrl("http://example.com", undefined), "http://example.com");
    assert.throws(() => gRequireHttpUrl("about:blank", undefined), /で始めてください/);
    assert.throws(() => gRequireHttpUrl("ftp://example.com/", undefined), /で始めてください/);
    assert.throws(() => gRequireHttpUrl("https://" + "a".repeat(2100), undefined), /2048字上限/);
    assert.throws(() => gRequireHttpUrl("", undefined), /空でない文字列/);
  });

  test("guards: requireHttpTab : about:blank案内・内部ページ固定拒否・http(s)通過", () => {
    assert.throws(() => gRequireHttpTab({ url: "about:blank" }), /まだページの読込が完了/);
    assert.throws(() => gRequireHttpTab({}, undefined), /まだページの読込が完了/);
    assert.throws(() => gRequireHttpTab({ url: "file:///etc/passwd" }), /内部ページへの書込みは固定拒否/);
    assert.throws(() => gRequireHttpTab({ url: "chrome://browser/content/browser.xhtml" }), /内部ページへの書込みは固定拒否/);
    assert.doesNotThrow(() => gRequireHttpTab({ url: "https://example.com/x" }));
  });

  test("guards: originOf : http(s)はorigin・それ以外はnull（opaque originは比較に使わない）", () => {
    assert.equal(gOriginOf("https://example.com/a?b=1#c", undefined), "https://example.com");
    assert.equal(gOriginOf("http://example.com:8080/x", undefined), "http://example.com:8080");
    assert.equal(gOriginOf("about:blank", undefined), null);
    assert.equal(gOriginOf("chrome://browser/content/browser.xhtml", undefined), null);
    assert.equal(gOriginOf("example.com", undefined), null);
    assert.equal(gOriginOf(undefined, undefined), null);
    assert.equal(gOriginOf(null, undefined), null);
  });

  test("guards: requireEntryOrigin : 突入時タブは突入時originに固定（会議決定2・fail-closed）", () => {
    const s = gState("write", [], 3, "https://bank.example");
    assert.doesNotThrow(() => gRequireEntryOrigin(9, "https://evil.example/", s), "突入時タブ以外（自開タブ等）は対象外");
    assert.doesNotThrow(() => gRequireEntryOrigin(3, "https://bank.example/transfer?id=7", s), "同一originなら経路が変わっても通過");
    assert.throws(() => gRequireEntryOrigin(3, "https://evil.example/", s), /別のサイト/, "origin不一致は拒否");
    assert.throws(
      () => gRequireEntryOrigin(3, "https://bank.example/", gState("write", [], 3, null)),
      /別のサイト/,
      "突入時origin未記録（http以外で突入）のままhttpに移ったら拒否・fail-closed"
    );
    assert.doesNotThrow(() => gRequireEntryOrigin(3, "about:blank", s), "現在が非http(s)はrequireHttpTab側の固定拒否に委ねる");
    assert.doesNotThrow(() => gRequireEntryOrigin(3, undefined, s), "URL不明も同様にrequireHttpTab側に委ねる（closeはrequireHttpTab無しで許可・内部ページのcloseは無害）");
  });

  test("guards: sudoUrlAllowed : 空allowlistは全拒否（fail-closed・host側の起動拒否と対）", () => {
    assert.equal(gSudoUrlAllowed("https://bank.example/", []), false);
    assert.equal(gSudoUrlAllowed("https://bank.example/", undefined), false);
    assert.equal(gSudoUrlAllowed("about:blank", undefined), false);
    assert.equal(gSudoUrlAllowed(undefined, ["https://a/"]), false);
  });

  test("guards: sudoUrlAllowed : 境界照合（origin完全一致＋パス境界・バイパス不成立）", () => {
    assert.equal(gSudoUrlAllowed("https://bank.example/login", ["https://bank.example/"]), true, "ルート許可はorigin全域");
    assert.equal(gSudoUrlAllowed("https://bank.example/login", ["https://bank.example/login"]), true);
    assert.equal(gSudoUrlAllowed("https://bank.example/login/sub", ["https://bank.example/login/"]), true, "パス境界: 末尾スラッシュ配下");
    assert.equal(gSudoUrlAllowed("https://bank.example.evil.com/", ["https://bank.example/"]), false, "origin完全一致でevil.com型バイパス不成立");
    assert.equal(gSudoUrlAllowed("https://bank.example/loginize", ["https://bank.example/login"]), false, "パス境界: loginizeはlogin配下でない");
    assert.equal(gSudoUrlAllowed("https://bank.example/", ["https://other.example/", "::::", "https://bank.example/"]), true, "無効URL混入はskipして継続");
    assert.equal(gSudoUrlAllowed("https://sub.bank.example/", ["https://bank.example/"]), false, "サブドメインはorigin不一致");
  });

  test("guards: msg/tabInfo : 整形と既定値", () => {
    assert.equal(gMsg(new Error("x"), undefined), "x");
    assert.equal(gMsg("str", undefined), "str");
    const info: unknown = gTabInfo({ id: 5, url: "https://a/" });
    if (!isRecord(info)) throw fail("tabInfo結果");
    assert.equal(info.tabId, 5);
    assert.equal(info.url, "https://a/");
    assert.equal(info.title, "", "title欠損は空文字既定");
  });

  test("guards: fetchHeaders : 件数・字種・重複・value検査（仕様会議第5回）", () => {
    assert.deepEqual(gFetchHeaders(undefined, undefined), [], "undefinedは空配列");
    assert.deepEqual(gFetchHeaders(null, undefined), [], "nullは空配列");
    assert.deepEqual(gFetchHeaders([{ name: "Authorization", value: "Bearer x" }], undefined), [{ name: "Authorization", value: "Bearer x" }], "正当ペアは通過");
    assert.throws(() => gFetchHeaders("x", undefined), /0〜10件/, "配列でない");
    assert.throws(() => gFetchHeaders(Array.from({ length: 11 }, () => ({ name: "a", value: "v" })), undefined), /0〜10件/, "11件は拒否");
    assert.throws(() => gFetchHeaders([{ name: "a b", value: "v" }], undefined), /RFC 7230/, "空白入りname");
    assert.throws(() => gFetchHeaders([{ name: "a", value: "" }], undefined), /1〜2000字/, "空value");
    assert.throws(() => gFetchHeaders([{ name: "a", value: "v" }, { name: "A", value: "w" }], undefined), /重複/, "大小文字違いの重複も拒否");
    assert.throws(() => gFetchHeaders([{ name: "a" }], undefined), /{name, value}/, "value欠落");
  });

  test("guards: requireFetchOrigin : 自開タブorigin限定（決定4・fail-closed）", () => {
    assert.doesNotThrow(() => gRequireFetchOrigin("https://api.example/v2/x", ["https://www.example", "https://api.example"], undefined), "一致originは通過");
    assert.throws(() => gRequireFetchOrigin("https://evil.example/", ["https://api.example"], undefined), /open_tab で開いて/, "origin不一致は拒否");
    assert.throws(() => gRequireFetchOrigin("https://api.example/", [], undefined), /rinkaがopen_tabで開いたタブがありません/, "自開タブ0は案内付き拒否");
    assert.throws(() => gRequireFetchOrigin("about:blank", ["https://api.example"], undefined), /で始めてください/, "非httpは拒否");
    assert.throws(() => gRequireFetchOrigin(null, [], undefined), /で始めてください/, "null urlは拒否");
  });

  test("guards: background.jsはrinkaGuards経由で使う（旧定義残存・in-page境界照合複製の静的検査）", () => {
    const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8") + "\n" + readFileSync(join(ROOT, "extension", "page-functions.js"), "utf8");
    assert.ok(!/^function (msg|tabInfo|requireHttpUrl|requireHttpTab|guardWrite)\(/m.test(bg), "ガード純関数の旧定義が残っていない");
    assert.ok(!/^const WRITE_CMDS/m.test(bg), "WRITE_CMDSの旧定義が残っていない");
    assert.ok(bg.includes("rinkaGuards.guardWrite("), "guardWriteはrinkaGuards経由");
    assert.ok(bg.includes("rinkaGuards.requireEntryOrigin("), "origin固定の呼び出しがある");
    assert.ok(bg.includes("rinkaGuards.sudoUrlAllowed("), "sudo境界照合はbackgroundで計算している");
    assert.ok(!bg.includes("function sudoUrlAllowed"), "in-pageへの境界照合複製が残っていない（真偽のみ渡す）");
    assert.ok(bg.includes("entryActiveTabOrigin"), "突入時originの記録がある");
    assert.ok(bg.includes("rinkaGuards.requireFetchOrigin("), "fetch_urlのorigin限定はrinkaGuards経由");
    assert.ok(bg.includes("openedTabs"), "自開タブ集合の追跡がある");
  });

  test("ext: background.jsのread_storage/src実装の静的検査", () => {
    const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8") + "\n" + readFileSync(join(ROOT, "extension", "page-functions.js"), "utf8");
    assert.ok(bg.includes('cmd === "storage/get"'), "storage/getのcmdハンドラがある");
    assert.ok(bg.includes("localStorage.getItem"), "localStorage.getItemで読む（getItemのみで書かない）");
    assert.ok(bg.includes("sessionStorage.getItem"), "sessionStorage.getItemで読む（getItemのみで書かない）");
    assert.ok(!bg.includes("localStorage.setItem") && !bg.includes("sessionStorage.setItem"), "page storageへの書込みは無い");
    assert.ok(bg.includes("SRC_TAGS"), "page_probeのsrc欄はSRC_TAGSで該当タグを限定している");
    assert.ok(bg.includes("runInPage(storageArgs.tabId, storageFunc"), "storage/getはarea付きでrunInPage経由");
  });

  test("ext: background.jsのpage_probe checked欄実装の静的検査（v0.4.5・仕様会議第7回）", () => {
    const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8") + "\n" + readFileSync(join(ROOT, "extension", "page-functions.js"), "utf8");
    const toolsSrc = readFileSync(join(ROOT, "native-host", "internal", "tools", "definitions.json"), "utf8");
    assert.ok(bg.includes("CHECKED_TYPES"), "checked欄はCHECKED_TYPESでinput種別を限定している");
    assert.ok(bg.includes("checked: checked,"), "probe応答要素にchecked欄がある");
    assert.ok(bg.includes("el.checked === true"), "checkedはel.checkedの読み取りのみ");
    assert.ok(toolsSrc.includes("checkedはinput[type=checkbox/radio]のみ真偽値"), "page_probe説明にcheckedの言及がある");
  });

  test("guards: xpi配布物とmanifest: guards/errors/capabilitiesがbackgroundより先に読まれる", () => {
    const manifestRaw: unknown = JSON.parse(readFileSync(join(ROOT, "extension", "manifest.json"), "utf8"));
    const manifest = expectRecord(manifestRaw, "manifest");
    const bgField = expectRecord(manifest.background, "background");
    const scripts = expectArray(bgField.scripts, "scripts");
    assert.deepEqual(scripts, ["guards.js", "errors.js", "capabilities.js", "page-functions.js", "background.js"], "共有scriptがbackgroundより先に読み込まれる");
    const outPath = buildExtensionXpi(ROOT, join(tmp, "xpi-guards"));
    const records = readCentralDirectory(readFileSync(outPath));
    assert.deepEqual(
      records.map((r) => r.name),
      [
        "manifest.json", "options.html", "options.css", "capabilities.js", "options.js",
        "guards.js", "errors.js", "page-functions.js", "background.js", "icons/icon.svg",
        "icons/icon-16.png", "icons/icon-32.png", "icons/icon-48.png",
        "icons/icon-64.png", "icons/icon-96.png", "icons/icon-128.png",
      ],
      "実xpiにguards.js・errors.js・options・PNG iconsが入っている"
    );
  });

  test("ext: page_probeのpasswordマスク（v0.4.6・平文valueを返さない）", () => {
    const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8") + "\n" + readFileSync(join(ROOT, "extension", "page-functions.js"), "utf8");
    assert.ok(bg.includes("isPassword"), "password判定がある");
    assert.ok(bg.includes('(isPassword ? "***" : cut(el.value))'), "password欄は***にマスクしてからcut対象にする");
    assert.ok(!/cut\(el\.value\)\s*: null/.test(bg.replace(/\(isPassword \? "\*\*\*" : cut\(el\.value\)\)/, "")), "マスクを迂回する平文value経路が残っていない");
    const toolsSrc = readFileSync(join(ROOT, "native-host", "internal", "tools", "definitions.json"), "utf8");
    assert.ok(toolsSrc.includes("***にマスク"), "page_probe説明にマスクの明記がある");
  });

  test("ext: open_tab直後about:blankレース対策（v0.4.6・openedTabOrigins・fail-closed維持）", () => {
    const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8") + "\n" + readFileSync(join(ROOT, "extension", "page-functions.js"), "utf8");
    assert.ok(bg.includes("openedTabOrigins.set(tab.id, rinkaGuards.originOf(args.url))"), "tabs/openで開いたURLのoriginを記録");
    assert.ok(bg.includes("openedTabOrigins.get(t.id)"), "net/fetchはabout:blank時に記録originへフォールバック");
    assert.ok(bg.includes("openedTabOrigins.clear()"), "切断時に全消去（fail-closed）");
    assert.ok(bg.includes("openedTabOrigins.delete(tabId)"), "ユーザー側でタブが閉じられたら削除");
    assert.ok(bg.includes("openedTabOrigins.delete(args.tabId)"), "tabs/closeで削除");
    assert.ok(bg.includes("openedTabOrigins.set(args.tabId, rinkaGuards.originOf(args.url))"), "tabs/navigateで自開タブのoriginを記録し直す");
  });

  test("host: rinka-host.sh diagnose 5層復旧診断（A4・汎用HTTPSとTailscale分離）", () => {
    const sh = readFileSync(join(ROOT, "native-host", "install", "rinka-host.sh"), "utf8");
    assert.ok(sh.includes('"${1:-}" == "diagnose"'), "diagnoseサブコマンドがある");
    const layers = ["L1 host到達", "L2 トークン", "L3 handshake", "L3 tools/list", "L4 上流経路", "L4 Tailscale", "L5 Vibe Work側登録"];
    for (const layer of layers) {
      assert.ok(sh.includes(layer), layer + " の層がある");
    }
    assert.ok(sh.includes('"${1:-}" == "--tailscale"'), "Tailscale固有検査の明示フラグがある");
    assert.ok(sh.includes("tools/list"), "tools/listでツールカタログ件数を数える");
    assert.ok(sh.includes("enddate"), "ts.net証明書の残日数チェックがある");
    assert.ok(!sh.includes("host/funnel落ち"), "Funnel限定の接続断文言を残さない");
  });

  // ============ 12. fillFunc（page-functions.jsのin-page入力関数・contenteditable対応 v0.4.7） ============

  /**
   * page-functions.js から fillFunc 宣言だけを切り出してNode上に載せる。
   * fillFunc は executeScript の直列化でin-pageに渡る自己完結関数なので、外部の補助関数に依存してはならない
   * （この切り出しに成功すること自体が自己完結性の機械検査になる）。
   * 依存（document/Event/InputEvent）は共通loaderの引数で偽物を束ねて注入する。
   */
  const loadFillFunc = (
    doc: unknown,
    eventCtor: unknown,
    inputEventCtor: unknown,
  ): ((fields: unknown, sudoFill: unknown, sudoAllowed: unknown) => Record<string, unknown>) => {
    const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8") + "\n" + readFileSync(join(ROOT, "extension", "page-functions.js"), "utf8");
    const m = bg.match(/\nfunction fillFunc\(fields, sudoFill, sudoAllowed\) \{[\s\S]*?\n\}\n/);
    if (m === null) throw fail("fillFunc宣言（自己完結での切り出し）");
    const loaded = loadHostFunction(m[0], "fillFunc", { document: doc, Event: eventCtor, InputEvent: inputEventCtor });
    const fn = expectFn(loaded, "fillFunc");
    return (fields: unknown, sudoFill: unknown, sudoAllowed: unknown): Record<string, unknown> =>
      expectRecord(fn(fields, sudoFill, sudoAllowed), "fillFunc結果");
  };

  /** 偽Event（contenteditableフォールバックがnew Event/input合成に使う分の形状）。 */
  const FakeEventCtor = function FakeEvent(this: { type: string; bubbles: boolean }, type: string, init?: { bubbles?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles === true;
  };

  /** 偽InputEvent（beforeinput合成のinputType/dataの確認用）。 */
  const FakeInputEventCtor = function FakeInputEvent(
    this: { type: string; bubbles: boolean; inputType: string; data: unknown },
    type: string,
    init?: { bubbles?: boolean; inputType?: string; data?: unknown },
  ) {
    this.type = type;
    this.bubbles = init?.bubbles === true;
    this.inputType = typeof init?.inputType === "string" ? init.inputType : "";
    this.data = init?.data;
  };

  type FakeEventRecord = { type: string; bubbles: boolean; inputType?: string; data?: unknown };

  /**
   * 偽ページ（document + 要素）。querySelectorAllは登録したselectorにだけ応じる。
   * execResult=falseのとき document.execCommand が false を返す（非対応環境のフォールバック検査用）。
   */
  const makeFakePage = (execResult: boolean) => {
    type FakeEl = {
      tagName: string;
      isContentEditable: boolean;
      type?: string;
      options: { value: string }[];
      value: string;
      textContent: string;
      events: FakeEventRecord[];
      focusCount: { n: number };
      focus: () => void;
      dispatchEvent: (ev: unknown) => boolean;
    };
    const bySelector: Record<string, FakeEl[]> = {};
    const execCalls: unknown[][] = [];
    const selectedContents: unknown[] = [];
    const selState = { removed: 0, added: 0 };
    const addEl = (selector: string, spec: { tag: string; editable?: boolean; type?: string; options?: string[] }): FakeEl => {
      const events: FakeEventRecord[] = [];
      const focusCount = { n: 0 };
      const el: FakeEl = {
        tagName: spec.tag.toUpperCase(),
        isContentEditable: spec.editable === true,
        type: spec.type,
        options: (spec.options ?? []).map((v) => ({ value: v })),
        value: "",
        textContent: "",
        events,
        focusCount,
        focus: () => { focusCount.n += 1; },
        dispatchEvent: (ev: unknown) => {
          const rec = expectRecord(ev, "event");
          const recorded: FakeEventRecord = {
            type: expectString(rec.type, "event.type"),
            bubbles: rec.bubbles === true,
          };
          if (rec.inputType !== undefined) recorded.inputType = expectString(rec.inputType, "event.inputType");
          if (rec.data !== undefined) recorded.data = rec.data;
          events.push(recorded);
          return true;
        },
      };
      bySelector[selector] = [...(bySelector[selector] ?? []), el];
      return el;
    };
    const doc = {
      querySelectorAll: (sel: string): FakeEl[] => bySelector[sel] ?? [],
      execCommand: (cmd: unknown, ui: unknown, value: unknown): boolean => {
        execCalls.push([cmd, ui, value]);
        return execResult;
      },
      createRange: () => ({ selectNodeContents: (n: unknown) => { selectedContents.push(n); } }),
      getSelection: () => ({
        removeAllRanges: () => { selState.removed += 1; },
        addRange: () => { selState.added += 1; },
      }),
    };
    const fill = loadFillFunc(doc, FakeEventCtor, FakeInputEventCtor);
    return { addEl, fill, execCalls, selectedContents, selState };
  };

  test("fillFunc: contenteditable要素は事前検査を通り execCommand insertText で入る（v0.4.7）", () => {
    const page = makeFakePage(true);
    const editor = page.addEl("#editor", { tag: "div", editable: true });
    const name = page.addEl("#name", { tag: "input", type: "text" });
    const r = page.fill(
      [
        { selector: "#editor", value: "こんにちはエディタ" },
        { selector: "#name", value: "なまえ" },
      ],
      false,
      false,
    );
    assert.equal(r.ok, true, "contenteditableとinputの混在バッチが通る");
    const fieldsOut = expectArray(r.fields, "fields");
    assert.equal(expectNumber(expectRecord(fieldsOut[0], "fields[0]").valueLength, "valueLength"), "こんにちはエディタ".length);
    assert.equal(expectNumber(expectRecord(fieldsOut[1], "fields[1]").valueLength, "valueLength"), "なまえ".length);
    // contenteditable側: focus → 全選択 → execCommand("insertText")。合成イベントは撃たない（ブラウザがinputを発火する）
    assert.equal(editor.focusCount.n, 1, "contenteditableはfocusしてから入れる");
    assert.equal(page.selectedContents[0], editor, "全選択（Range.selectNodeContents）で既存内容を選ぶ");
    assert.deepEqual(page.execCalls, [["insertText", false, "こんにちはエディタ"]], "execCommand insertTextで挿入");
    assert.equal(editor.events.length, 0, "execCommand経路では合成input/beforeinputを撃たない");
    assert.equal(editor.value, "", "contenteditableにvalueは書かない（textContent編集）");
    // input側は従来どおり
    assert.equal(name.value, "なまえ");
    assert.deepEqual(name.events.map((e) => e.type), ["input", "change"], "input欄はinput+change合成");
  });

  test("fillFunc: execCommand不対応環境はフォールバック（全選択→textContent置換→beforeinput/input合成）", () => {
    const page = makeFakePage(false);
    const editor = page.addEl("#editor", { tag: "div", editable: true });
    const value = "フォールバック本文";
    const r = page.fill([{ selector: "#editor", value }], false, false);
    assert.equal(r.ok, true, "execCommandがfalseでもフォールバックで入る");
    assert.equal(editor.textContent, value, "textContentを値で置換");
    assert.equal(page.selectedContents.length, 2, "全選択はexecCommand前とフォールバック前の2回");
    assert.deepEqual(
      editor.events.map((e) => e.type),
      ["beforeinput", "input"],
      "beforeinput→inputの順で合成",
    );
    const before = editor.events[0];
    assert.equal(before.inputType, "insertText", "beforeinputはinputType=insertText");
    assert.equal(before.data, value, "beforeinputのdataに値");
    assert.equal(before.bubbles, true, "beforeinputはbubbles");
    assert.equal(editor.events[1].bubbles, true, "inputもbubbles");
    assert.equal(expectNumber(expectRecord(expectArray(r.fields, "fields")[0], "fields[0]").valueLength, "valueLength"), value.length);
  });

  test("fillFunc: contenteditableでない素のdivは新文言で拒否", () => {
    const page = makeFakePage(true);
    page.addEl("#plain", { tag: "div" });
    const r = page.fill([{ selector: "#plain", value: "x" }], false, false);
    assert.equal(r.ok, false);
    assert.equal(
      expectString(r.error, "error"),
      "fill: 対象は input/textarea/select/contenteditable のみです: #plain",
      "エラー文言はcontenteditable込みの新文言",
    );
  });

  test("fillFunc: 既存拒否の不変（0件・複数件・未対応input種別・select option・password sudo）", () => {
    const page = makeFakePage(true);
    page.addEl("#one", { tag: "input", type: "text" });
    page.addEl("#file", { tag: "input", type: "file" });
    page.addEl("#pw", { tag: "input", type: "password" });
    page.addEl("#sel", { tag: "select", options: ["1", "2"] });
    assert.equal(
      expectString(page.fill([{ selector: "#none", value: "x" }], false, false).error, "error"),
      "fill: セレクタに一致する要素がありません: #none",
    );
    page.addEl("#one", { tag: "input", type: "text" }); // 2要素目で複数ヒット
    assert.equal(
      expectString(page.fill([{ selector: "#one", value: "x" }], false, false).error, "error"),
      "fill: セレクタが複数要素に一致します: #one",
    );
    assert.equal(
      expectString(page.fill([{ selector: "#file", value: "x" }], false, false).error, "error"),
      "fill: このinput種別は拒否です（type=file）: #file",
    );
    assert.equal(
      expectString(page.fill([{ selector: "#sel", value: "3" }], false, false).error, "error"),
      "fill: selectにこの値のoptionがありません: #sel",
    );
    assert.equal(
      expectString(page.fill([{ selector: "#pw", value: "x" }], false, false).error, "error"),
      "fill: password欄への入力はRINKA_SUDO_FILL設定で許可されたときのみ可能です",
    );
    assert.equal(
      expectString(page.fill([{ selector: "#pw", value: "x" }], true, false).error, "error"),
      "fill: このURLはRINKA_SUDO_FILL_URLSの境界照合に通りません（origin完全一致＋パス境界）",
      "sudo有効でも境界照合までは通らない",
    );
  });

  test("fillFunc: input/select正常系は不変（value設定＋input/change合成・selectはoption検査を通って設定）", () => {
    const page = makeFakePage(true);
    const box = page.addEl("#box", { tag: "textarea" });
    const sel = page.addEl("#sel", { tag: "select", options: ["1", "2"] });
    const r = page.fill(
      [
        { selector: "#box", value: "複数行\n本文" },
        { selector: "#sel", value: "2" },
      ],
      false,
      false,
    );
    assert.equal(r.ok, true);
    assert.equal(box.value, "複数行\n本文", "textareaはvalueで入る");
    assert.equal(sel.value, "2", "selectは既存optionのvalueだけ入る");
    assert.deepEqual(box.events.map((e) => e.type), ["input", "change"]);
    assert.deepEqual(sel.events.map((e) => e.type), ["input", "change"]);
    assert.equal(page.execCalls.length, 0, "input/textarea/selectにはexecCommandを使わない");
  });

  test("ext: page-functions.js/tool-definitions.jsonのcontenteditable対応の静的検査（v0.4.7）", () => {
    const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8") + "\n" + readFileSync(join(ROOT, "extension", "page-functions.js"), "utf8");
    assert.ok(bg.includes("el.isContentEditable === true"), "contenteditable判定はisContentEditable（属性直読みでなく真正値）");
    assert.ok(bg.includes('document.execCommand("insertText"'), "execCommand insertTextで挿入");
    assert.ok(bg.includes("fill: 対象は input/textarea/select/contenteditable のみです"), "拒否文言はcontenteditable込み");
    const toolsSrc = readFileSync(join(ROOT, "native-host", "internal", "tools", "definitions.json"), "utf8");
    assert.ok(toolsSrc.includes("contenteditable"), "page_fill説明にcontenteditableの明記");
    const fixture = readFileSync(join(ROOT, "test", "fixtures", "contenteditable.html"), "utf8");
    assert.ok(fixture.includes('<label for="text-input">'), "inputへlabelを関連付ける");
    assert.ok(fixture.includes('<label for="sel">'), "selectへlabelを関連付ける");
  });

};

