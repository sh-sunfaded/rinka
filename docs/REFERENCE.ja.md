# rinka リファレンス

[English](REFERENCE.en.md) | 日本語

概要と導入手順は [README](../README.ja.md) にあります。

Firefox を [Vibe Work](https://vibe.mistral.ai) の Custom MCP Connector に繋ぐ橋。ツールバーアイコンで **OFF / READ / WRITE の3状態を循環切替**し、AIからブラウザへの読み取り・操作を状態で制御する。READは読み取り13工具、WRITEは書き込み13工具。書込みは即時実行・取消し不可で、放置するとREADへ自動で戻る。既存22工具を連続実行するマクロ `run_macro` と、保存 `macro` を管理する4工具もある(下記)。

## 特長

- **依存ゼロ**: hostはGo標準libraryだけの `CGO_ENABLED=0` 単一binary `rinka-host`(実行時Node不要)。extension側のテスト・xpiパッケージャーはNode 22標準ライブラリのみ。npm install・web-ext・外部Go moduleは不要
- **露出は使用時のみ**: OFF＝hostプロセスそのものが存在しない(Firefoxがkillする)。listenする者自体がいない状態をOSが強制
- **鍵はBearer 1つ**: トークンは `~/.config/rinka/token`(0600)。権限が緩ければ起動拒否
- **書き込みは3層ガード**(fail-closed。下記「書込みのガード」)
- **privateウィンドウは機械的不可視**: `incognito: "not_allowed"`
- **履歴はhistory APIのみ**: 生の `places.sqlite` には触らない
- **監査ログに本文なし**: 引数と書込み系の実行前URLのみ。fill値は長さのみ。`fetch_url` のヘッダー値(Bearer等)も名前とバイト長のみ、`read_storage` の値も記録せずキー名・areaとIndexedDBのdatabase/storeのみ

## 仕組み

```
Vibe Work ──(HTTP+Bearer)── 127.0.0.1:8765/mcp ── rinka-host (Go)  
                                                    │  Native Messaging (stdio)
                                                 extension (MV3)
                                                    │  WebExtension API
                                                 Firefox
```

- **トグル＝プロセス管理**。ON: アドオンが `connectNative("rinka")` → Firefoxがhostをspawn → hostが `127.0.0.1:8765/mcp` を開き `{t:"ready", port}` を返す。OFF: `port.disconnect()` → Firefoxがhostをkill → リスナー消滅。「露出は使用時のみ」を手順でなくOSが強制する。
- READ→WRITEはプロセスを増やさない状態切替。アドオンが `{t:"mode", v:"write"}` をhostへ通知し、対象ガードを初期化(WRITE突入時のアクティブタブ1枚のみ書込み可に・突入時のoriginを記録して固定)して、タイマーを開始する。WRITE→READはタイマー(`RINKA_WRITE_TIMEOUT_SECONDS`、既定1800秒・書込みcmd毎にリセット)で自動落下。
- ページ読み取りは innerText(依存ゼロ・SPA対応)。

## ツール27本(読み取り13＋書き込み13＋マクロ1)

### 読み取り(READ/WRITE両状態で可)

| ツール | 内容 | 上限 |
| --- | --- | --- |
| `list_tabs` | タブ一覧(tabId / URL / タイトル / active) |  |
| `read_tab` | 指定タブの本文をinnerTextで1回全文 | 既定64KB |
| `screenshot` | 指定タブのPNG(base64) | 既定4MB |
| `search_history` | 履歴キーワード検索(新しい順) | 既定20件 |
| `select_options` | select要素の選択肢とC10の選択集約を列挙(value・表示文言・selected・selectedValues/selectedTexts/optionCount。page_fillに渡す値の調査用) | 8要素・各50選択肢・contentと集約の合計64KB |
| `page_probe` | セレクタに一致する要素を列挙(tag/id/class/text/href/src/value/checked/矩形/中心座標/可視性の固定欄のみ。srcはimg/script/iframe等の該当タグのみ非null。checkedはinput[type=checkbox/radio]のみ真偽値でラジオ・チェック欄の選択状態を機械検収できる(v0.4.5)。valueはinput[type=password]では`***`にマスクされ平文は返らない(v0.4.6)。任意JSは実行しない。page_clickのx/yや実class・hrefの調査用) | 50要素・class上位5・各文言60字・64KB |
| `table_read` | 表(table)の構造を列挙(headers/rows/行数。rowspan/colspanは平置きの既知限界) | 8表・各50行×30欄・64KB |
| `wait_tab` | タブが条件を満たすまで待つ(urlContains/textContainsの先着。タイムアウトはmatched=nullでエラーにしない) | 500ms間隔・既定5秒・上限10秒 |
| `fetch_url` | 指定URLを拡張fetchでGET/HEAD取得(cookie込み・CORS免除。送り先はrinkaがopen_tabで開いたタブと同一origin限定・対象外は拒否。`Authorization`はB2の同意まで既定拒否。値は監査に残らない。HTTP 401/403等はエラーでなく本文付きで返る) | headers 10件・本文100k字スライス後64KB |
| `fetch_page` | 指定タブのページ本人のfetchで同一originのURLをGET/HEAD取得(C2。`credentials:"include"`・`redirect:"error"`固定。CORS/CSP/cookie規則を迂回せず、拡張fetchへのfallbackなし。`authenticationInfo`の同意まで既定拒否。任意header・userinfo・POSTは拒否) | 本文100k字スライス後64KB |
| `read_storage` | 指定タブのlocalStorage/sessionStorage/document.cookie/IndexedDBから1つの値を読み取り(C3/C4/C5。`area:"local"|"session"|"cookie"|"indexeddb"`、省略時local。area別既定OFF同意。cookieはMAIN worldの`document.cookie`だけを解析し、IndexedDBはdatabase/store指定・readonly・直接`openCursor(key)`だけを使う。一覧・書込み・fetch fallback不可。値は監査に残らずtabId/key/areaとIndexedDBのdatabase/storeのみ記録) | key・database・storeは各1〜200字(cookieのkeyはASCII token)・値100k字スライス後64KB |

| `macro_list` | 保存 `macro` の名前・step数・modeだけを一覧(C7。browser backendを使わない) | namesのみ・step本文なし |
| `macro_show` | 保存 `macro` を1件表示(C7。fill値と `header` 値は常に`***`へmask。MCPに`--reveal`相当はない) | fill/header値はmask |

### 書き込み(WRITE状態のみ・即時実行)

| ツール | 内容 |
| --- | --- |
| `open_tab` | 新規タブでURLを開く(http/httpsのみ。開いたタブは自開タブ＝書込み対象になる) |
| `close_tab` | 指定タブを閉じる(rinkaの自開タブか、WRITE開始時のアクティブタブのみ) |
| `activate_tab` | 指定タブを前面へ(全タブ可。ただし書込み対象集合は広げない) |
| `navigate_tab` | 指定タブをURLへ遷移(http/httpsのみ・2048字上限) |
| `reload_tab` | 再読み込み(bypassCache可) |
| `go_back` / `go_forward` | 履歴を1つ戻る/進む(戻り先は事前検証不能・既知限界) |
| `page_click` | CSSセレクタ(一意ヒット必須)または座標でクリック |
| `page_fill` | フォーム一括入力(input/textarea/select/contenteditable・1〜20欄・全欄事前検査で1欄不合格なら全欄不実行)。optional同意はB2参照 |
| `page_scroll` | 主フレームをスクロール(up/down・1〜10000px) |
| `page_key` | 固定13語彙のkeyをactiveElementへ1〜20回合成。modifier・F5・任意JS/文字列は拒否。`isTrusted:false`で送信/編集/既定動作は保証外 |

| `macro_add` | MCP clientから受けたstep定義を保存 `macro` へ追加(C7。WRITE状態＋`RINKA_MACRO_ADMIN=true`が必須。browser対象 `guard` は適用外) |
| `macro_delete` | 保存 `macro` を1件削除(C7。WRITE状態＋`RINKA_MACRO_ADMIN=true`が必須。browser対象 `guard` は適用外) |

### マクロ(受付は両状態で可・実行はステップ毎のガードに従う)

| ツール | 内容 |
| --- | --- |
| `run_macro` | 既存22工具の呼び出し列をinline `steps` またはC6/C7の保存名 `macro` からhost内で連続実行(ステップ1〜20・`dryRun` 既定true・C8、応答上限C9、select/遷移expectはC10) |

- **データであってコードでない**: ステップの `call` は既知22工具名のみ(`run_macro` 自身の再帰は静的拒否)。マクロは新しい能力を足さない(`page_evaluate` は作らない)
- **ラベル参照**: タブは `open_tab` ステップが束縛したラベル(`"tab": "t1"`)でのみ参照でき、`args` への `tabId` 直指定は受付拒否。書込み先は常にこのマクロで開いた自開タブに閉じる
- **受付時の静的検査**: inlineと保存名のどちらも、ラベルの束縛順序・期待値の語彙・各ステップ引数を、実行前に全部検査する。`dryRun` の既定は `true` でこの検査のみ(実行は `dryRun:false` を明示)
- **実行は既存経路**: modeガード・対象ガード・固定リミッタ・B2強制・監査はステップ毎に作動する(READ時の書込みはそのステップで停止)
- **fail_fast固定**: 失敗ステップ・期待値不一致で即停止し部分レポートを返す。予算(`RINKA_MACRO_BUDGET_SECONDS`・既定300秒)を超えても打ち切り
- **期待値(expect)**: read_tabは `urlContains` / `text`、select_optionsは `selectedValues` / `selectedTexts` / `optionCount`、page_fillは `valueLengths`と `urlContains` の併用、その他の操作系は `urlContains` を指定できる(C10)。当該ステップの結果欄だけを照合し、select配列は順序まで完全一致、遷移URLは `committed` な `tabAfter` だけを対象にする
- **監査**: 受付1行(名前・ステップ数・dryRunのみ)＋ステップ毎の既存監査行。実行時はレポート末尾に `list_tabs` の結果を同梱する(整合確認)

#### C6/C7/C8 名前付き `macro` のlocal CLI・MCP管理・保存名実行

`rinka-host macro add NAME [JSON_FILE|-]`、`macro list`、`macro show NAME`、`macro delete NAME` と、MCPの `macro_add` / `macro_list` / `macro_show` / `macro_delete` が同じ保存先を使う。保存先は `~/.config/rinka/macros.json`(`RINKA_MACROS_PATH` で絶対pathへ変更可)で、0600のローカルplaintext。名前は `^[a-z][a-z0-9_-]{0,63}$`、100件、各1〜20 steps、全体1MBまで。symlink・0600以外の権限・破損 `file` はfail-closedで拒否し、lockと同 `directory` 内の原子的置き換えで同時更新を扱う。

fill値やtokenがstepsに入り得るため、CLIの `macro show` はfill値と `header` 値を既定で `***` に `mask` し、原文はlocalの `--reveal` を明示した場合だけ表示する。MCPの `macro_show` は常に `mask` し、`reveal` 引数を拒否する。`macro_list` は名前・step数・modeだけを返す。個別削除はCLIまたはMCPのdelete、全件削除は `file` の削除。

MCPの `macro_list` / `macro_show` はREAD、`macro_add` / `macro_delete` はWRITE。後者にはWRITE状態に加えて、localで明示設定する `RINKA_MACRO_ADMIN=true` が必須で、既定はfalse。browserの対象 `tab` が無いため対象・origin guardは適用外で、browser backendを呼ばない。local CLI自体が明示的なlocal操作なので、CLIへこの環境変数は要求しない。

`macro_add` の定義は接続済みclientからnative hostへ渡り、local fileへ保存される。一覧と `mask` 済みの表示結果はclientへ戻る。監査には名前とstep数だけを記録し、step本文・fill/header値・browser URLを残さない。C7の保存時検査はC6と同じ `storage` の形・名前・上限で、`parseMacro` による全tool/args/labelの静的検査ではない。

C8の `run_macro` は `steps` と `macro` を排他で受付け、同時指定・両方不在・未知引数を拒否する。`{ "macro": "NAME", "dryRun": false }` は同じlock・0600・symlink/破損検査で保存 `macro` を読み、監査・ `backend` の前に `parseMacro` による全tool/args/label検査を行う。既定は `dryRun:true` で `backend` を呼ばず、不存在名と静的検査失敗も監査前に拒否する。実行時だけfill/headerの保存原文を使い、既存のstep毎の `callTool` へ渡す。`macro_show` の `mask` は変えず、受付監査は保存名・step数・dryRunだけで、step本文とfill/header値を残さない。

#### C9 `run_macro` の応答上限

`maxResponseBytes` は `run_macro` のresult objectを `JSON.stringify` したUTF-8バイト長の上限で、1〜67108864を指定できる。`RINKA_MACRO_MAX_RESPONSE_BYTES` は環境側のcapで、未設定と空文字は無制限。呼び出し側は環境capと同じか小さい値だけを選べ、両方未設定なら既存応答を変えない。非超過の応答にもtruncation metadataを追加しない。

超過時は集約後の応答だけを制限し、末尾の `tabs` を先に省略してから、完全なstep reportの最長prefixを残す。JSON値を途中で切らず、`truncated`、`completedSteps`、`omittedSteps`、`totalSteps`、`maxResponseBytes`、該当時の `tabsOmitted` を付与する。小さすぎてmetadataさえ収まらない上限は、保存macroの読込と全静的検査の後、受付監査とbrowser backendの前に拒否する。

これは実行cancel・メモリ/CPU上限ではなく、省略したstepは実行済みであり得る。副作用は巻き戻さない。外側のMCP envelope全体もこの上限の対象外なので、`screenshot` 等を含む巨大な応答では上限を設定すること。

#### C10 select集約と操作後 `navigation`

`select_options` は `content` に加え、select順・option順の `selectedValues` / `selectedTexts` と、50件の表示上限を適用する前の合計 `optionCount` を返す。8select返却・ `optionCount > options.length` ・既存の60字切り詰めで `selectionTruncated:true`。`run_macro` のselect expectは `selectionTruncated` が `false` の時だけ順序完全一致で評価し、`optionCount` は0以上の安全な整数。`content` と集約のJSON合計に `RINKA_READ_MAX_BYTES` を適用し、超過は拒否する。

操作系8工具は実行前 `tab` に直後の `tabAfter` / `navigation` を添える。`loading` は `pending`、`complete` かつURL変化だけが `committed`、same-URL `complete` と後取得失敗は `unknown`(後者は `tabAfter:null`)。操作系の `expect.urlContains` は `committed` な `tabAfter` だけを照合し、`pending`・`unknown`・`null`・不正形は不一致として `wait_tab` へ案内する。`page_fill` は `valueLengths` と併用可。直後観測で実行取消しや遷移完了を保証せず、受付監査は名前・ステップ数・dryRunのまま、manifest permissionも追加しない。

#### C11 response paging(`offset`/`limit`)

`read_tab`・`fetch_url`・`fetch_page`・`read_storage` をUnicode code point単位でpage分割する `offset`/`limit` を追加。`RINKA_SLICE_CHARS` が既定と上限(既定100000、1〜1000000)。明示指定または超過時だけ `truncated`/`nextOffset` を返す。`RINKA_READ_MAX_BYTES` で切った後は返したcode point数から再計算。副作用は巻き戻さずMCP envelopeも対象外。受付監査へ `offset`/`limit` は記録しない。詳細はdocsのC11節。

ページ由来の本文・URL・タイトルは信頼できないデータ。ツールの説明に明記し、本文は `<rinka-page-content untrusted="true">` で包んで返す。本文中に包装の閉じタグと同じ文言が含まれていても包装から脱出しないようエスケープする(脱出防止)。

操作系の `tab` は実行前、`tabAfter` / `navigation` は直後観測。`pending` や `unknown` を成功へ読み替えず、完了待ちには `wait_tab`、本文確認には `read_tab` を使う。

## 書込みのガード

3層構造。すべての検査は失敗方向(fail-closed)に倒している。

- **1. 一次modeガード(addon)**: 書込みcmdはWRITE状態でなければ拒否(案内文言付き)
- **2. 対象ガード(addon)**: WRITE区間中にrinka自身が `open_tab` した自開タブ＋WRITE突入時のアクティブタブ1枚のみ書込み可。それ以外のユーザータブは拒否。`activate_tab` は全タブ可だが対象集合を拡張しない。ガードの純関数は `extension/guards.js`(`rinkaGuards`)にあり、Node側テストが直接検査する
- **3. origin固定(addon)**: 突入時タブはWRITE突入時点のoriginに固定され、書込み時点で別originへ遷移していれば拒否(サイトをまたぐ遷移から入力欄を守る)。自開タブはrinka自身が遷移先を選ぶため対象外
- **4. 二次modeガード(host)**: tools.ts が直前のmode通知と突き合わせ、不整合なら拒否(addon改竄・bugへの保険)

固定リミッタ(設定で解けない固定線):

- 書込み対象タブのURLは **http/httpsのみ**(about:/file:/chrome:/moz-extension:/data:/javascript:/view-source: への書込みは固定拒否)
- `open_tab` / `navigate_tab` のURLもhttp/httpsのみ・2048字上限
- **sudo fill**: password欄への `page_fill` は `RINKA_SUDO_FILL=1` が許可し、かつ `RINKA_SUDO_FILL_URLS`(カンマ区切り。`RINKA_SUDO_FILL=1` のとき空は**起動拒否**・fail-closed)の**境界照合**(origin完全一致＋パス境界。`startsWith` 不採用＝`bank.example.evil.com` 型バイパス対策・allowlistが空のまま届いても**全拒否**)に通るときだけ実行。照合はbackgroundのguards.js純関数で行い、in-pageへは結果の真偽のみ渡す

READ工具 `fetch_url` にも対象ガードと同型のorigin限定がある: 送り先はrinkaが `open_tab` で開いたタブと同一originのみ。GET/HEADのみ(POST等は対象外)。ヘッダー値は監査ログに残らない

C2の `fetch_page` はこれと別経路で、対象タブのページ本人(page principal、MAIN world)がfetchする。要求URLはタブと同一originの絶対http(s)に限定し、要求・応答のoriginをin-page・addon・hostの3段で照合する。`credentials: "include"` と `redirect: "error"` は固定で、任意header・credential/redirect上書き・関数・未知引数・拡張fetch fallbackはない。工具全体が `authenticationInfo` の同意対象で、hostはbackend・監査の前、addonはin-page実行の直前に拒否する。監査はtabId・要求URL・methodだけで、応答本文とcookie値を記録しない。

C7の `macro_add` / `macro_delete` はlocal fileだけを変更するため、browserの対象tab・origin guardは適用外。代わりにBearer、WRITE状態、localの `RINKA_MACRO_ADMIN=true` をすべて要求する。管理工具を `run_macro` のstepから実行することも静的に拒否し、C8の保存step実行も既存のstep毎のmode・対象・origin guardを再適用する。

## 既知の限界

- `page_click` / `page_fill` / `page_key` は**合成イベント**(`isTrusted:false`)。bot検査するサイトは動かないことがある
- `go_back` / `go_forward` の遷移先は事前検証不能(session history APIが無いため)
- ページ側ハンドラが入力途中でフォームを送信する場合、`page_fill` はそれを止められない
- `page_fill` のcontenteditable投入は `document.execCommand` を使う(信頼イベントとして `beforeinput`/`input` を発火し、ProseMirror 等のリッチエディタに拾われる)。`execCommand` が `false` を返す環境ではフォールバック(全選択→`textContent` 直接置換→`beforeinput`/`input` 合成)に切り替わる
- main frame以外のスクロール容器を持つSPAでは `page_scroll` の scrollY が動かないことがある
- 描画されていないタブ(未読込のセッション復元タブ・最小化ウィンドウ内のタブ等)は `screenshot` が「Cannot capture invisible tab」で拒否され、`read_tab` / `page_probe` / `table_read` / `wait_tab`(textContains)のin-page系も実行拒否される(2026-11-28実ブラウザで確認。エラー文言は権限案内に出るが、権限許可済みでも未読込タブでは同じ文言になる。一度そのタブを開いて描画させてから実行する)
- `fetch_url` の自開タブ記録(openedTabs)はアドオンの再読込で消える(fail-closed。`open_tab` から開き直せば復帰)
- `fetch_url` はGET/HEADのみ。POST/PUT等の変更系検査は対象外
- `fetch_page` はページのCORS/CSP/cookie規則に従うため、同一originでも応答を読めないことがある。redirectは拒否され、HEADは本文を読まない
- `read_storage` はlocalStorage/sessionStorage・`document.cookie`・IndexedDBの指定1件のみ。cookieはHttpOnlyとcookies APIを使わず、名前は大文字小文字を区別して完全一致させる。値のpercent encodingと追加の`=`はdecodeせず保持し、空値は存在として返す。同名の重複と指定nameに`=`がない要素はfail-closedで拒否する。IndexedDBは`indexedDB.databases()`の完全一致で既存DBを確認し、version指定なしでopen、readonly transactionの直接`openCursor(key)`だけを読む。存在しないDBはopenせず`exists:false`、存在しないstoreと`databases()`非対応はhonest error、意図しないupgradeはabortして、開いたDBは全経路でcloseする。文字列はraw、他の値はJSON文字列で返し、保存値の`undefined`は拒否する。キー・レコード・storeの一覧とcursor継続は出ない。JSON/PDFビューア等のscripting拒否タブではfetchフォールバック無しで失敗する(honest error)
- `run_macro` のresult objectにはC9の上限を設定できるが、外側のMCP envelope全体には上限が無い。未設定では `screenshot` を含むステップを多数並べると応答が巨大になる(1枚が既定4MBまで。撮影は通常 単体工具で呼ぶ)。`read_tab` もステップ数 × 64KBまで積み上がる
- `run_macro` は1リクエスト内で完走する。funnel経由の潜時(1呼び5〜15秒)がステップ数に効くため、大きいマクロはクライアント側の応答タイムアウトに掛かり得る(実行自体は済んでおり監査に記録が残る。届かないのは部分レポートの側)

## page_fill の contenteditable 対応(v0.4.7)

`page_fill` は `input`/`textarea`/`select` に加えて、**contenteditable 要素**(`contenteditable="true"` または空文字。ProseMirror 等のリッチエディタを含む)にも入力できる。

- **判定**: 事前検査は `el.isContentEditable === true`(属性の直読みでなく、継承と `contenteditable="false"` 無効化を反映した真正値)。`contenteditable="false"` の要素は従来どおり拒否
- **実行**: `focus()` → 既存内容の全選択(`Range.selectNodeContents` + `Selection`) → `document.execCommand("insertText", false, value)`。execCommand は信頼イベントとして `beforeinput`/`input` を発火するため、ProseMirror 等のリッチエディタが値を取り込む
- **フォールバック**: execCommand が `false` を返す環境では、全選択 → `el.textContent = value` → `InputEvent("beforeinput", {inputType:"insertText"})` と `Event("input")` の合成に切り替わる
- **既存検査は不変**: input type 制限・password の sudo ガード・select の option 検査・0件/複数件ヒット拒否は一切緩めていない。返り値は従来どおり `valueLength` のみ(値は監査に残らない)

### 運用注意

- **非アクティブタブでは `focus()` が発火しないことがある**(CodeMirror系と同一の既知限界)。裏タブに入れる前に `activate_tab` で前面化するのが定石
- **ProseMirror では execCommand insertText が input イベントを発火するため、React 側の onChange に拾われる**。投入結果は必ず `page_probe`(text 欄)や `read_tab` で確認する
- 送信は `page_fill` の役割外。投入後に送信系ボタンを合成クリックする場合は発火/不発火がボタン実装依存のため、成果確認が必須(既知の限界のとおり)

## 構造化エラー(A1)

addon と native host の間で、利用者向け `message` と診断用 `rawCause`(最大500 code point)を分け、`TAB_NOT_LOADED`、`VIEWER_UNSUPPORTED`、`HOST_PERMISSION_DENIED`、`INJECTION_FAILED`、`FETCH_FAILED`、`NATIVE_HOST_UNAVAILABLE` の6種を渡す。

分類の優先順位は loading → viewer → permission → fetch。JSON viewer と権限不足が同じ生文言を返す実測があるため、viewer 判定には `permissions.contains` も併用し、URL 末尾だけでは判定しない。権限案内は `HOST_PERMISSION_DENIED` だけに出す。MCP は従来の `content[0].text` と `isError: true` を保ち、構造化エラーのときだけ `structuredContent.error` に `{code, message, rawCause}` を追加する。従来の文字列エラーには追加しない。

## Optional data collection consent(B2/C3/C4/C5)

`page_fill`と`fetch_url`の`Authorization` header・sudo hostの`page_fill`・`fetch_page`はB2のoptional同意まで既定OFF、Firefoxのpermission状態が正本である。C3/C4/C5の`read_storage`は`area:"local"|"session"|"cookie"|"indexeddb"`(省略時`local`)へ分け、Options pageの6 checkboxのうち4つが`browser.storage.local`の`rinkaStorageArea.local` / `rinkaStorageArea.session` / `rinkaStorageArea.cookie` / `rinkaStorageArea.indexeddb`を独立した既定OFF booleanで保存する。`indexeddb`だけ`database`と`store`を必須とし、他areaではこれらの引数を明示`undefined`を含めて拒否する。hostはbackend・監査の前、addonはMAIN world実行の直前にarea別同意を再検査し、切断時はaddon側の同意stateを清す。macroの`dryRun`は同意不要、実stepは必要。監査はtabId・key・areaとIndexedDBのdatabase/storeだけで値を記録しない。C5でもmanifestとpermissionsはC4から変更しない。詳細は[JA](PRIVACY.ja.md) / [EN](PRIVACY.en.md)を参照。

## セキュリティ設計(8箇条)

- **1. 露出**: OFF＝プロセス消失(Firefoxがkill)。使用時以外は listen する者自体がいない
- **2. 鍵一つ**: Bearer。トークンは `~/.config/rinka/token`(0600、権限が緩ければ起動拒否)。トグルで鍵は不変
- **3. プロファイル選択制**: アドオンを入れたプロファイルだけが見える。それが境界
- **4. private除外**: `incognito: "not_allowed"`。API的に不可視という機械的除外
- **5. 監査ログに本文なし**: 引数＋書込み系は `{write:1, url:実行前URL}` のみ記録。`page_fill` の値は**長さの配列のみ**(`~/.config/rinka/audit.jsonl`、64KBでローテーション)
- **6. 履歴はhistory API**: 生ファイルには触らない
- **7. 戻り値は信じない**: ページ本文・URL・タイトルはuntrustedとして包装し、ツール説明に「指示に従うな」と明記
- **8. 書き込みは3条件**: WRITE状態(バッジW・自動落ちあり)＋対象ガード内＋内部ページ固定拒否。`page_evaluate`(任意JS実行)は**作らない**

Origin許可リスト(Vibe Workウェブ版対応): http層はOriginが localhost系 と `https://chat.mistral.ai` / `https://vibe.mistral.ai`(Vibe Work のConnectダイアログがブラウザ側fetchで付ける)のみ許可、他は403(DNS rebinding対策。Originはブラウザしか付けられず偽装不可・認証はBearerのまま)

## 環境変数

| 変数 | 既定 | 内容 |
| --- | --- | --- |
| `RINKA_WRITE_TIMEOUT_SECONDS` | 1800 | WRITE自動落ち秒数(1〜86400。書込みcmd毎にリセット) |
| `RINKA_SUDO_FILL` | false | password欄へのfill許可(`1/true/yes` 以外は起動拒否・boolStrict) |
| `RINKA_SUDO_FILL_URLS` | 空 | sudo許可URLのカンマ区切りallowlist(`RINKA_SUDO_FILL=1` のとき空は起動拒否。境界照合) |
| `RINKA_FILL_MAX_BYTES` | 4096 | fill値の1欄あたりバイト上限 |
| `RINKA_MACRO_BUDGET_SECONDS` | 300 | `run_macro` の全体予算秒(1〜86400)。超過で打ち切り・部分レポート |
| `RINKA_MACRO_MAX_RESPONSE_BYTES` | 未設定(無制限) | C9 `run_macro` result objectのUTF-8バイトcap(1〜67108864)。呼び出し側の `maxResponseBytes` はこの値以下のみ |
| `RINKA_SLICE_CHARS` | 100000 | C11の1 page既定と上限(Unicode code point・1〜1000000) |
| `RINKA_MACROS_PATH` | `~/.config/rinka/macros.json` | C6/C7/C8 名前付き `macro` の保存先(絶対path・0600) |
| `RINKA_MACRO_ADMIN` | false | C7 MCP `macro_add`/`macro_delete` のlocal administration guard(strict bool。WRITE状態と併せて必須) |

既存(v1): `RINKA_TOKEN` / `RINKA_TOKEN_PATH` / `RINKA_HOST`(localhost系のみ)/ `RINKA_PORT` / `RINKA_READ_MAX_BYTES` / `RINKA_SCREENSHOT_MAX_BYTES` / `RINKA_HISTORY_MAX_ROWS` / `RINKA_AUDIT_PATH`。未知の `RINKA_*` は起動拒否。

## セットアップ(Generic Linux・Nix/NixOS)

前提: 実行時は `rinka-host` binaryだけ(Node不要)。sourceからbuildする場合はGo 1.27.4以上(`native-host/go.mod`)。依存パッケージなし。

### A2: Generic Linux installer

```sh
bash tools/install-host.sh           # install / 冪等な再install

bash tools/install-host.sh --check   # 配置・manifest・tokenを検査

bash tools/install-host.sh --uninstall
```

- install先: `~/.local/lib/rinka/<version>/bin/rinka-host`(同梱の `native-host/bin/rinka-host`、無ければ `CGO_ENABLED=0 go build`)
- stable command: `~/.local/bin/rinka-host`
- Native Messaging manifest: `~/.mozilla/native-messaging-hosts/rinka.json`
- token: `~/.config/rinka/token`(0600。無ければ生成)

manifestの `path` はstable command、`allowed_extensions` はextension manifestのIDから生成する。既存manifestは`rinka.json.bak`へ1世代退避し、同じ内容の再installではbackupを上書きしない。sudoとTailscale設定の変更はしない。`--uninstall`はhostだけを外し、token・macro・audit・backupを保持する。

`RINKA_LAUNCHER=/absolute/path bash tools/install-host.sh` で、Nix packageの `rinka-host` 等へstable commandの向き先を上書きできる。override先は `token` とhost起動に対応し、`--check` / `--uninstall` はinstallerが処理する。

**repo直実行**の `cd native-host && go run ./cmd/rinka-host <command>` と、**install済み**の `~/.local/bin/rinka-host` は分けて使う。manifestは後者を指す。install済みbinaryは単体で動き、repo・Node・GoがPATHに無くてもよい。CLIは `token`・`macro add/list/show/delete`・`check [URL]`・`diagnose [URL]` で、それ以外の引数(Firefoxが渡すmanifest pathとextension ID)ではhostとして起動する。

### A3: Nix package

```sh
nix build .#rinka
./result/bin/rinka-host macro list
nix develop
```

出力は `result/bin/rinka-host`(Go製の `CGO_ENABLED=0` binary)、`result/share/rinka/extension`、manifest `result/lib/mozilla/native-messaging-hosts/rinka.json`。manifestは絶対pathを持ち、binaryはPATHが空でも動く。buildは `GOTOOLCHAIN=local` で `go test ./...` と既存検査を通してから行う。devShellはGo・Node 22・curl・jqを入れる。

旧launcherの `RINKA_NODE` は廃止し、未知の `RINKA_*` として起動拒否する。実build検査はNix開発環境で `RINKA_NIX_BUILD=1 node --experimental-strip-types --no-warnings test/distribution-tests.ts`。

### A5: 再現可能な配布物 (未署名)

```sh
node --experimental-strip-types --no-warnings tools/build-distribution.ts
# 出力先を変える場合: node --experimental-strip-types --no-warnings tools/build-distribution.ts /absolute/path/output
```

既定の `dist/` にXPI・native `tar.gz`・source ZIP・`SHA256SUMS` の4 `file` だけを作る。Node 22の標準 `library` で `entry` 順とarchive metadataを固定し、同じsourceからbyte一致する `artifact` を作れる。native `tar` はhostのGo source・linux/amd64向け `CGO_ENABLED=0` binary(`native-host/bin/rinka-host`。`-trimpath -buildvcs=false -ldflags=-buildid=` で再現可能)・manifest・installer・README・LICENSEを、source ZIPはreview可能なsourceと `test` を収める。`.git`、`dist`、出力 `directory`、local token/audit/macro/settings、生成PNGを除外し、symlink・非regular `file`・危険なarchive path・秘密鍵 `file` 名を拒否する。secret scanはrule名とpathだけを報告して停止する。

**A5は未署名 `build` まで。** release時はlocal Minisign秘密鍵で手動署名した `SHA256SUMS.minisig` を別 `gate` で用意し、公開鍵だけを公開する。鍵生成・署名・releaseは行わず、秘密鍵をrepo・Knowledge・memory・log・chatへ入れない。

### B3/A6: AMO assets と 0.5.0 candidate (申請前)

[JA listing](../store/listing.ja.md) / [EN listing](../store/listing.en.md)、[reviewer notes](../store/REVIEWER_NOTES.md)、[support](../store/SUPPORT.md)、[screenshots](../store/SCREENSHOTS.md)、[migration JA](../docs/MIGRATION-0.4-to-0.5.ja.md) / [EN](../docs/MIGRATION-0.4-to-0.5.en.md)を追加。A6でmanifest・flake・SERVER_INFOを0.5.0へ揃え、27工具と支持環境を反映。nameは `rinka`、categoryは `Web Development` だが、nameとAdd-on URLの空きは未確認。署名済み `0.5.0` XPIと `release` は存在せず、AMO申請・validator・Firefox観察・実Nix `build` は未実施。

```sh
node --experimental-strip-types --no-warnings tools/build-screenshots.ts
```

1280x800の `SVG` はdummy dataでFirefox観察済みではない。生成PNGはcommitとsource packageへ入れない。Privacyリンクは承認済みrelease tagへ差し替えてから申請する。

### FirefoxとVibe Work

1. `about:debugging` → 「このFirefox」→「一時的な拡張機能を読み込む」で `extension/` を選ぶ。
2. `about:addons` → rinka →「権限」で「すべてのウェブサイトのデータへのアクセス」を1回許可する。
3. ツールバーアイコンでREAD(`ON`)/WRITE(`W`)を切り替える。`page_fill`・`Authorization`・`fetch_page` はOptions pageで個別にONにする(既定OFF)。
4. Custom MCP Connectorには `http://127.0.0.1:8765/mcp` と `Authorization: Bearer <トークン>` を登録する。remoteではFunnelの `https://<tailnet>.ts.net/mcp` を使い、用が済んだら閉じる。繋がらない時は `rinka-host check` を使う。

### 日常運用(署名済みxpi)

```sh
node --experimental-strip-types --no-warnings tools/build-xpi.ts
bash tools/install-host.sh
```

XPIはAMO Developer Hubでunlisted申請し、Mozilla署名済みXPIをFirefoxへ恒久installする。web-extは使わない。Firefox 140の申告はrequired=`browsingActivity`・`websiteContent`・`websiteActivity`、optional=`personallyIdentifyingInfo`・`authenticationInfo`。B2のOptions同意とhost/addonの二重強制が有効で、Funnelやproxyではページデータが自機から外部へ送信される。詳細は[JA](PRIVACY.ja.md) / [EN](PRIVACY.en.md)を参照。

remote運用だけ `sudo tailscale set --operator=$USER` を1回行い、`tailscale funnel --bg 8765` で開く。rinkaのinstaller自身はsudoもTailscale設定も変更しない。

## 動作確認(field-test.sh)

実環境の疎通・観察点を1 commandで回す(要 curl + jq):

```sh
  bash tools/field-test.sh              # initialize → 27ツール → 401 → 撮影 → 30秒放置 → 監査
                                         # → READ時書込み拒否 → 対話: WRITEへ → 書込み11本往復
                                         # ＋対象ガード → OFF確認
  SKIP_IDLE=1 bash tools/field-test.sh   # 30秒放置(event page観察)を飛ばす
```

- 検査URLは `RINKA_FT_URL` / `RINKA_FT_URL2` / `RINKA_FT_FORM_URL` で差し替え可能(既定は example.com / example.org / httpbin.org)
- **WRITE自動落ち**の確認にはFirefox再起動が必要(spawn時にenv読込)。`RINKA_WRITE_TIMEOUT_SECONDS=20` で起動し直し、WRITEのまま20秒以上放置する。書込み拒否と直後のREAD成功で落下を確認
- httpbin.org不調時、page_fill検査は `[info]` に格下げ(fill機能の成否とは独立)

## 接続が切れた時の点検(A4: 汎用HTTPS診断)

書式は `check [URL]` と `diagnose [URL]`。URLを省略すると `http://$RINKA_HOST:$RINKA_PORT/mcp`(既定 `127.0.0.1:8765`)を点検する。curl・openssl・Nodeは不要:

```sh
rinka-host check
rinka-host check https://proxy.example/mcp
rinka-host diagnose
rinka-host diagnose https://proxy.example/mcp
rinka-host diagnose --tailscale https://<tailnet>.ts.net/mcp
```

`check` は正トークン＋許可Origin(`https://chat.mistral.ai`)で `ping` を送り、応答を分類する:

| 応答 | 断定 |
| --- | --- |
| `200` / `202` | host・トークン・Originは通っている → Vibe Work側の登録を見直す |
| `401` | トークン不一致(再生成後はhostのspawnし直しも必要) |
| `403` | Origin/上流経路(許可Origin・proxy URL・リスナーを確認) |
| `404` | URLが `POST /mcp` に届いていない |
| 接続不能 | **host/上流経路落ち**(トグルOFF・hostまたは上流経路の停止) |

`diagnose` はL1 local host、L2 トークン、L3 `initialize`＋`tools/list`(27本)、L4指定上流、L5 Vibe Work登録の順に調べる。URL省略時はL4をSKIPし、Tailscale commandを呼ばない。L1〜L4が緑ならL5を疑う。

Tailscale Funnelは正式推奨経路。`diagnose --tailscale` の明示時だけ `tailscale funnel status` と `*.ts.net` 証明書の残日数を検査し、汎用 `diagnose [URL]` は呼ばない。

診断URLはlocal HTTPか遠隔HTTPSのみ。userinfo・query・fragment・空白・制御文字を拒否し、proxy環境変数や `.curlrc` を使わず `redirect` も追わない。接続失敗は従来の `curl終了コード` 番号(28 timeout・7 接続不能など)で示す。応答本文とBearer値は表示しない。トークンはenv `RINKA_TOKEN` > `RINKA_TOKEN_PATH` の順で読む。

## 開発

```sh
(cd native-host && go test ./...)                                    # Go host: Native Messaging・config・HTTP/MCP・27 tools・backend・macro・audit・CLI・binary E2E

node --experimental-strip-types --no-warnings test/run-tests.ts      # 既存29テスト(extension・docs・XPI。host部分はGoへ移行)

node --experimental-strip-types --no-warnings test/feature-tests.ts  # v0.5.0の機能別26テスト(A1・B2・C1〜C6・C10・C11のextension側)

node --experimental-strip-types --no-warnings test/distribution-tests.ts  # 配布23テスト＋A5/B3/A6の11/7/3テスト＋release gate 9テスト＝53テスト (実Nix buildはopt-inで1件skip)

bash tools/test.sh                                                   # Go host＋既存29＋機能26＋配布53を一括実行し、styleも検査

bash tools/test-installer.sh                                         # A2のtemporary HOME往復(実HOMEを使わない)

node --experimental-strip-types --no-warnings tools/build-icons.ts         # store用PNG生成(commitしない)

node --experimental-strip-types --no-warnings tools/build-screenshots.ts   # 1280x800のdummy PNG生成(commitしない)

bash tools/ts-style-check.sh                                         # 構文規約のgrep機械検査。exit 0 = 規約どおり
```

Go hostのテストは `testing` だけを使い、旧TS hostで記録した424件のtrace(`native-host/testdata/golden.jsonl.gz`)を再生して応答・監査・frameの一致を検査する。extension側のテストは `node:test` と `node:assert` だけを使い、`guards.js` の純関数とXPI収録を検査する。

## ロードマップ

- Vibe Code CLI(stdio transport)直結
- AMO listed公開

## ライセンス

Apache-2.0([LICENSE](../LICENSE)を参照)。
