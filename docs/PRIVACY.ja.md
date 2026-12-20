# rinka プライバシーとデータ棚卸し

この文書は、Firefox拡張・native host・MCP応答・ローカルファイル・外部接続経路について、何を読み、どこへ渡し、どこに残すかを対応づける。

対象は **v0.4.7 + A1/B0/B1/B2/C1/C2/C3/C4/C5/C6/C7/C8/C9/C10/C11** の現行実装である。各節の「現在の実装」と「予定（未実装）」を混同しないこと。予定機能を、現在すでに収集しているとは読めない。

English: [PRIVACY.en.md](PRIVACY.en.md)

## 現在の実装

### データ棚卸し

| データ | 具体例 | 読む・送る時点 | 主な送信先 | ローカルへの残り方 |
| --- | --- | --- | --- | --- |
| browsing activity | タブID・URL・タイトル、履歴検索語と検索結果、ナビゲーション先 | `list_tabs`、`search_history`、タブ操作時 | native host、MCPを呼んだVibe Work | 監査ログにURL・検索語などが残り得る |
| website content / activity | ページ本文、select選択肢、要素・表、スクリーンショット、待機条件、`fetch_url`・`fetch_page`の応答本文 | 各READ工具の実行時 | native host、MCPを呼んだVibe Work | 取得した本文・画像は監査ログへ書かない |
| フォーム入力と書込み | URL、selector、クリック対象、`page_fill`の値、`page_key`のkeyと回数 | WRITE工具の実行時 | Firefoxの対象ページ、結果はVibe Workへ | fill値そのものではなくフィールド数と値のバイト長、keyと回数を記録 |
| storage | 指定キーの`localStorage` / `sessionStorage`値、指定nameの`document.cookie`値、指定DB・store・keyのIndexedDB値を各1件（C3/C4/C5・area別opt-in） | `read_storage`の実行時 | native host、MCPを呼んだVibe Work | 値は記録せず、タブID・キー名・areaとIndexedDBのdatabase/storeを記録 |
| fetchヘッダーとcookie | `fetch_url`の`Authorization`を含む任意header、ブラウザが`credentials: "include"`で送るcookie | `fetch_url`、READのfetch fallback、`fetch_page`の実行時 | 指定した対象origin | `fetch_url`のheader値は記録せず名前とバイト長を記録。`fetch_page`はtabId・要求URL・methodのみ記録 |
| マクロ | `run_macro`のinline stepsと、C6/C7が保存する名前付き `macro` のsteps（fill値・header値・C10 expect値を含み得る） | inline/保存名の実行・dryRun、local CLI、C7 MCP管理、C9応答制限時 | 実stepと結果（C9のtruncation metadataを含む）はnative hostとVibe Work。C7の `add` 定義は接続済みclientからnative hostへ渡り、一覧と `mask` 済み `show` はclientへ戻る | `run_macro`の受付監査は名前・ステップ数・dryRunだけで、上限値も記録しない。C7管理監査も名前とstep数だけでstep本文を残さない。保存 `macro` は`~/.config/rinka/macros.json`（0600）のローカルplaintext |
| ローカルファイルと設定 | Bearer token、環境変数、native messaging登録、監査ログ、C6/C7/C8の保存macro | host起動・工具実行・local CLI/MCP管理・保存名実行時 | tokenはMCP認証に使用。保存 `macro` はlocal CLIとMCPが読み書きし、C8は保存名を解決して読む。MCP showは `mask` 済みだけを送る | 下の「保存と削除」を参照 |

`fetch_url`のheader値は、Vibe Workからの引数としてnative hostとFirefox拡張も経由し、指定した対象originへ送る。cookieはFirefoxがcookie設定に従って対象originへ付与し得る。fetch応答本文はMCP結果としてVibe Workへ戻る。

C2の`fetch_page`は、指定タブのページ本人（page principal、MAIN world）が同一originの絶対http(s) URLへGET/HEADする。`credentials: "include"`と`redirect: "error"`を固定し、ページのCORS・CSP・cookie規則を迂回しない。任意header・credential/redirect上書き・userinfo・POST・拡張fetch fallbackを拒否し、要求と応答のoriginをin-page・addon・hostで照合する。応答本文とcookie値は監査へ書かず、tabId・要求URL・methodだけを記録する。

C3/C4の`read_storage`は、`area`省略時を`local`とし、`cookie`のkeyを1〜200字のASCII tokenへ限定する。cookieは`document.cookie`だけを`;`で分割し、先頭のspace/tabを除き、最初の`=`でnameとvalueへ分ける。valueのspace・追加の`=`・percent encodingはdecodeせず保持し、空valueは`exists:true`・`value:""`、不存在は`exists:false`・`value:null`で返す。同名の重複と指定nameに`=`がない要素は、値を一意に確定できないためfail-closedで拒否する。HttpOnly cookie・cookies API・cookie関連permissionは使わない。

C5の`area:"indexeddb"`は、`tabId`・`key`・`area`に加えて`database`と`store`を必須とする。key・database・storeはそれぞれ空でない1〜200字の文字列で、他のareaではdatabase/storeを明示`undefined`を含めて拒否し、未知引数も拒否する。MAIN worldで`indexedDB.databases()`のname完全一致だけを調べ、利用者が指定したDBが存在しない場合は新規作成せずopenもせず`exists:false`・`value:null`を返す。既存DBだけをversion指定なしでopenし、指定storeの存在を確認してからreadonly transactionの直接`openCursor(key)`を1回だけ使う。存在しないストア（store）と`databases()`非対応はhonest errorとし、意図しないupgradeとreadonly transactionのabortもhonest errorにする。開いたDBは成功・不存在・errorの全経路でcloseする。レコード・storeの一覧、cursor継続、`getAll`、key range、書込み・削除、任意JS、cookies API、新しいpermission、fetch fallbackは使わない。文字列はrawのまま、他の保存値は`JSON.stringify`した文字列で返す。空文字列は存在し、保存値の`null`は`"null"`、保存値の`undefined`と直列化不能値は拒否し、存在しないrecordは`exists:false`・`value:null`である。既存の100000字sliceとhostのbyte上限を併用する。

MCP応答shapeは`tab`・`key`・`exists`・`truncated`・`value`の既存5欄のまま、area・database・storeを追加しない。addonとhostは要求との一致としてarea・database・storeも厳格に照合してから、hostが既存shapeへ整える。hostはbackend・監査の前、addonはMAIN world実行の直前にarea別同意を強制する。監査へ記録するのはtabId・key・areaとIndexedDBのdatabase/storeだけで、値は記録しない。

`websiteContent`には、URLだけではなくページ由来の本文・要素・画像・storage値が含まれる。`browsingActivity`には、タブや履歴に関する操作情報が含まれる。`websiteActivity`には、ページ上での操作ややり取りに関する情報が含まれる。`search_history`はlocalのFirefox historyを検索する機能で、第三者のsearch providerへ検索語を送信する機能ではないため、`browsingActivity`に分類する。

現行manifestの`data_collection_permissions.required`は`browsingActivity`・`websiteContent`・`websiteActivity`の3項目、`optional`は`personallyIdentifyingInfo`・`authenticationInfo`の2項目である。`personallyIdentifyingInfo`にはページ本文等に含まれる個人情報、`authenticationInfo`にはAuthorization header・password・token等の認証情報が該当し得る。telemetry・crash report・product improvement metricsを送らないため、技術・操作metricsの分類は申告しない。工具呼び出しへの直接応答である構造化errorをtelemetryとは混同しない。

**B2でoptional同意の強制を実装済みである。** `personallyIdentifyingInfo`は`page_fill`全体を既定OFFにする同意として扱う。hostがselectorだけからpassword欄を確実に判定できないため、fail-closedでfill全体を対象にする。`authenticationInfo`は、`fetch_url`のcase-insensitiveな`Authorization` header・`RINKA_SUDO_FILL`有効hostの`page_fill`・`fetch_page`全体を既定OFFにする同意として扱う。他の`fetch_url` headerは従来どおりである。

`options_ui`の`options.html`は6つのcheckboxを持ち、すべて既定OFFである。B2の2つは変更というuser gestureから`browser.permissions.request` / `remove({data_collection: [...]})`を呼び、Firefoxのpermission状態を正本にする。C3/C4/C5の4つは`browser.storage.local`の`rinkaStorageArea.local`・`rinkaStorageArea.session`・`rinkaStorageArea.cookie`・`rinkaStorageArea.indexeddb`へ、area毎に独立したbooleanだけを保存する。他areaの読込結果を上書きしないため、複数のOptions page間で取消しが復活しない。ページstorageの値はここへ保存しない。backgroundはready時・permission/storage変更時・機微cmd実行直前にpermissionと4 areaを再読し、古い非同期読込が新しいstateを上書きしないgeneration検査を入れ、hostへcapability名とarea名だけを通知する。hostは初期値を空にし、backend呼出し前に`requireCapability` / `requireStorageArea`で強制する。addonも実fetch・fill・`fetch_page`・storage読込みの直前で再検査し、切断時はmemory上の同意を空にする。

`page_key`は固定13語彙の`keydown`/`keyup`を`document.activeElement`へ1〜20回合成するWRITE工具である。modifier・F5等のbrowser reserved shortcut・任意JS/任意文字列はhost・addon・in-pageの3段で拒否する。合成イベントは`isTrusted:false`で、ページ側handlerが動いてもform送信・文字編集・browser既定動作を保証しない。監査にはtab ID・key・回数・write・実行前URLを記録し、ページ本文は記録しない。

`run_macro`の実stepも同じ`callTool`経由で強制する。`dryRun`はbrowser backendを呼ばず、保存名指定時はlocal macro fileの静的検査だけを行うため、optional同意も `area` 別同意も要求しない。capability検査・監査へ `header` 値やfill値、storage値を書かない。C3/C4/C5の実stepも `area` 別同意を要求する。

C6のlocal CLI（`rinka-host.sh macro add NAME`、`macro list`、`macro show NAME`、`macro delete NAME`）は、名前付き `macro` を`~/.config/rinka/macros.json`へ0600のローカル `plaintext` で保存する。名前は`^[a-z][a-z0-9_-]{0,63}$`、100件、各1〜20 steps、全体1MBまで。fill値やtokenがstepsに入り得る。`macro show`はfill値と `header` 値を既定で`***`へ `mask` し、原文はlocalの`--reveal`を明示した場合だけ表示する。`macro delete NAME`で個別削除し、file自体を削除すれば全 `macro` を削除できる。symlink、0600以外の権限、破損 `file` はfail-closedで拒否し、lockと同 `directory` 内の原子的置き換えで同時更新を扱う。

C7ではMCPの`macro_add`/`macro_list`/`macro_show`/`macro_delete`が同じ保存経路を使う。`macro_list`と`macro_show`はREAD、`macro_add`と`macro_delete`はWRITE状態に加えてlocalの`RINKA_MACRO_ADMIN=true`を必須とする既定OFFのlocal administration guardで保護する。browserの対象 `tab` が無いため対象・origin guardは適用外で、browser backendを呼ばない。`macro_add`の定義は接続済みclientからnative hostへ渡ってlocal fileへ保存され、一覧と表示結果はclientへ戻る。`macro_show`はfill値と `header` 値を常に`***`へ `mask` し、`reveal`引数は拒否する。`macro_list`は名前・step数・modeだけを返す。監査には名前とstep数だけを記録し、step本文・fill/header値・browser URLを残さない。保存時検査はC6と同じ `storage` の形・名前・上限であり、`parseMacro`による全tool/args/labelの静的検査ではない。

C8の名前reference（`run_macro`の`macro`引数）では、inline `steps`と保存名`macro`を排他で受付け、同時指定・両方不在・未知引数を拒否する。保存名は同じlock・0600・symlink/破損検査を通ってlocal fileから読み出され、監査とbrowser backendの前に`parseMacro`による全tool/args/label検査を受ける。既定の`dryRun:true`は `backend` を呼ばず、不存在名と検査失敗は監査前の拒否である。`dryRun:false`の実行だけfill/header値の保存原文を使い、既存のstep毎の`callTool`へ渡す。`macro_show`の`mask`は変わらず、`run_macro`の受付監査は保存名・step数・dryRunだけでstep本文とfill/header値を残さない。`macro_add`の保存時検査が全静的検査でない点は変わらない。

C9の`maxResponseBytes`は、`run_macro`のresult objectを`JSON.stringify`したUTF-8バイト長へ1〜67108864バイトの上限を設ける。`RINKA_MACRO_MAX_RESPONSE_BYTES`は環境側のcapで、未設定と空文字は無制限、呼び出し側は同じか小さい値だけを指定できる。非超過の応答は既存形のまま返す。超過時は集約後に末尾`tabs`を先に省略し、次に完全なstep reportの最長prefixだけを残す。JSON値は切らず、`truncated`、`completedSteps`、`omittedSteps`、`totalSteps`、`maxResponseBytes`、該当時の`tabsOmitted`をclientへ返す。小さすぎる上限は保存macroの読込と全静的検査の後、受付監査とbrowser backendの前に拒否し、受付監査へ上限値を追加記録しない。

この制限は実行cancelではなくメモリ/CPU上限でもない。省略したstepは実行済みであり得る。副作用は巻き戻さない。外側のMCP envelope全体は上限の対象外で、省略されなかった結果だけがclientへ戻る。

C10の`select_options`は、既存のwrapped `content`に加えて`selectedValues`・`selectedTexts`・`optionCount`・`selectionTruncated`を返す。選択valueと表示文言は構造化欄でもnative hostとVibe Workへ渡る。`content` JSONと集約JSONの合計へ`RINKA_READ_MAX_BYTES`を適用し、超過は拒否する。8select返却時・`optionCount > options.length`時・既存の60字切り詰め時は`selectionTruncated:true`で、`run_macro`のselect expectは`selectionTruncated`が`false`の時だけ順序完全一致を評価する。

C10の`navigate_tab`・`reload_tab`・`go_back`・`go_forward`・`page_click`・`page_fill`・`page_scroll`・`page_key`は、実行前`tab`に加えて直後取得の`tabAfter`と`navigation`をnative hostとVibe Workへ返す。`loading`は`pending`、`complete`かつURL変化だけが`committed`、same-URL `complete`は`unknown`、後取得失敗は`tabAfter:null`と`unknown`である。操作系の`expect.urlContains`は`committed`な`tabAfter`だけを照合し、`pending`・`unknown`・`null`では不一致として`wait_tab`へ案内する。`page_fill`は`valueLengths`と`urlContains`を併用できる。

C10のexpect値には選択表示文言やURLを含み得るため、inline stepsと保存`macro`のローカルプレーンテキストへ残る。受付監査は名前・ステップ数・dryRunだけで、expect値・選択文言・`tabAfter`・`navigation`を記録しない。既存の工具別監査も実行前URLと従来の引数概要だけを記録する。新しいデータカテゴリとmanifest permissionは追加しない。

C11の`offset`/`limit`は、`read_tab`・`fetch_url`・`fetch_page`・`read_storage`の応答本文をUnicode code point単位でpage分割するresponse pagingである。`RINKA_SLICE_CHARS`は1 pageの既定と上限で、既定100000、指定範囲は1〜1000000である。`limit`は省略時に`RINKA_SLICE_CHARS`、指定時はその以下の1以上の整数、`offset`は0以上の安全な整数である。明示指定または超過のときだけ`truncated`と`nextOffset`を返し、通常の非超過応答は既存shapeのまま返す。`read_storage`は互換のため`truncated`を常に残す。addonが返す`page` metadata（offset・total・truncated・nextOffset）はhostが要求とwindow長までfail-closedで照合し、metadataがない旧addonへの応答だけhost側でsliceする。

`RINKA_READ_MAX_BYTES`は従来通り最終byte防衛で、UTF-8で切った後に実際に返したcode point数から`truncated`/`nextOffset`を再計算する。pagingは実行cancel・メモリ/CPU上限・副作用の巻き戻しではなく、外側のMCP envelope全体も上限の対象外である。受付監査は従来の引数概要だけで、`offset`・`limit`と本文を追加記録しない。`run_macro`のdryRunはpaging引数も静的検査するが、受付監査は名前・ステップ数・dryRunのままである。

### ブラウザ外へ渡る流れ

1. Firefox拡張は、要求されたタブ情報・ページデータ・操作結果をnative hostへ渡す。
2. native hostは`POST /mcp`のMCP応答を作る。既定URLは`http://127.0.0.1:8765/mcp`で、Bearer tokenとOrigin検査を使う。
3. Vibe Workが工具を呼ぶと、引数と結果がVibe Workへ届く。これにはURL、ページ本文、スクリーンショット、履歴結果、storage値が含まれ得る。C7の`macro_add`ではstep定義が接続済みclientからnative hostへ渡り、`macro_list`と `mask` 済みの`macro_show`結果がclientへ戻る。C8の`macro`指定では保存名がclientからnative hostへ届き、保存 `file` 全体や `show` の原文が自動送信されることはない。実stepの結果は既存工具と同じくclientへ戻る。C10の選択集約・tabAfter・navigationとexpect評価結果もclientへ戻る。C9で省略したstep報告と末尾`tabs`はclientへ送らず、代わりにtruncation metadataを返すが、省略したstepのブラウザー側副作用まで取消すものではない。
4. Vibe Workウェブ版からFunnelやproxy経由で接続する場合、これらのページデータは**自機から外部へ送信**される。ローカルのnative hostへ渡した時点で処理は終わらない。

### 監査ログの境界

既定の監査ログは`~/.config/rinka/audit.jsonl`である。ツールがページから取得した本文・スクリーンショット・storage値・`document.cookie`値・IndexedDB値・`page_fill`の値・fetch header値・`fetch_page`の応答本文と `cookie` 値は記録しない設計である。C7の `macro` 管理もstep本文・fill/header値を記録せず、名前とstep数だけを残す。C8の `run_macro` 受付監査も保存名・step数・dryRunだけで、保存step本文とfill/headerの保存原文を記録しない。C10でもexpect値・選択文言・tabAfter・navigationを受付監査へ追加しない。C11でも`offset`・`limit`を追加しない。local管理には `browser` の実行前URLを付けない。

ただし、引数として渡されたURL、履歴検索語、selector、`wait_tab`の`textContains`などは記録され得る。文字列は200字で切り、書込み系には実行前URLを付ける。したがって「監査ログにページ由来の文字列が一切入らない」とは言えない。

## 外部接続経路

### Tailscale Funnel（リモート接続の推奨経路）

`tailscale funnel --bg 8765`を使うと、Vibe Workウェブ版からのMCPリクエストがTailscale経由で自機のhostへ届く。Bearer tokenを含むリクエスト引数は外部から自機へ届き、ページデータを含む工具結果は逆方向に流れて自機から外部へ送信される。

Funnelを閉じればこの経路は使えなくなる。TailscaleとVibe Work側の接続metadata・内容の保持期間は、このrepoでは制御できない。各サービスの設定と削除手段を確認すること。

### 汎用HTTPS proxy

Funnelを使わない汎用HTTPS proxyも、利用者が明示的に設定した場合の経路である。TLSとBearer認証を必須とし、運営者へ、Bearer token・ページ本文・header値をaccess logへ残さない契約と設定を確認してから使うこと。

このrepoはproxy側のログ設定を検査も削除もできない。「HTTPSだから内容が残らない」とは考えないこと。

### cron_relay

`cron_relay`はconnector登録を維持するための選択肢であり、ページデータの上流到達経路の代替ではない。登録維持だけに使い、工具結果の送信経路を兼ねない構成を基本とする。登録にBearer tokenを渡す設定なら、そのrelayにもtokenが届くことを利用者が確認すること。

## 保存と削除

| 対象 | 既定場所と保護 | 保持・削除 |
| --- | --- | --- |
| Bearer token | `~/.config/rinka/token`。ファイルは0600相当の権限を要求。環境変数や`RINKA_TOKEN_PATH`で変更可能 | host停止後にファイルを削除し、tokenを再生成すれば旧tokenを無効化できる。環境変数に置いた場合はその環境からも削除 |
| 監査ログ | `~/.config/rinka/audit.jsonl`。新規作成時は0600 | 64KB（65,536バイト）に達すると`.1`へローテーションし、世代は1つ。`RINKA_AUDIT_PATH`で変更可能。host停止後に本体と`.1`を削除 |
| Native messaging登録 | Firefoxが拡張とhostを接続するための登録ファイルとhost launcher | アンインストール時は登録ファイルとlauncherも削除 |
| storage area同意 | Firefoxの`browser.storage.local`に`rinkaStorageArea.local` / `rinkaStorageArea.session` / `rinkaStorageArea.cookie` / `rinkaStorageArea.indexeddb`のbooleanだけ。ページstorage値は保存しない | OptionsでOFFにするとfalseへ更新。拡張を削除すればFirefoxが拡張storageも削除 |
| 保存マクロ | `~/.config/rinka/macros.json`。C6/C7/C8のlocal CLI・MCP・保存名実行が0600を強制し、fill値やtokenを含み得るローカルplaintext | `rinka-host.sh macro delete NAME`またはMCP `macro_delete`で個別削除。fileを削除すれば全件削除。`RINKA_MACROS_PATH`で変更した場合はその `file` も削除 |

ローテーションやファイル削除は、バックアップ、Copy-on-Write filesystem、SSDの残存データまで確実に消去することを保証しない。Firefox側の履歴・cookie・site dataはrinkaの監査ログとは別で、Firefoxの設定から管理する。

Vibe Work、Tailscale、proxy、`cron_relay`側のデータは、各サービスのconnector削除・セッション削除・ログ削除手段で管理する。ローカルファイルを消しても、すでに送信済みの遠隔側データまで消えるとは限らない。

## 予定（未実装）

現時点で追加の予定機能は無い。将来の設計入力を追加するときは、**現在のv0.4.7 + A1/B0/B1/B2/C1/C2/C3/C4/C5/C6/C7/C8/C9/C10/C11では未実装**であることを明記し、現時点でその値を収集しているとは読めないようにする。実装する変更では、コード・manifest・この文書・`test/distribution-tests.ts`を同じ変更で更新する。
追加の読み取り能力を実装するときは、opt-inと権限表示を同じ変更で導入する。既定で新しいデータカテゴリを収集しない。**B2/C3/C4/C5は現行の`page_fill`・`Authorization` header・`fetch_page`・local/sessionStorage・`document.cookie`・IndexedDBだけを強制済みへ更新しており、将来の予定機能へ同意toggleを先行追加したものではない。**

## 利用者の制御

- ツールバーアイコンでOFFへすれば、拡張はnative hostを停止する。
- READ/WRITEを分け、WRITEでは対象origin・sudo allowlist・自動落下を併用する。MCPの `macro` 追加・削除には、既定OFFの`RINKA_MACRO_ADMIN`をlocalで明示的にONにする場合だけ使う。
- Firefoxのhost permissionと、各工具へ渡すURL・キー・headerを必要最小限にする。
- Options pageで、使う`page_fill`・`Authorization` header・`fetch_page`・local/sessionStorage・`document.cookie`・IndexedDBに対応する同意だけをONにし、不要になったらOFFへ戻す。6つとも既定OFFである。
- リモート接続を使わないならFunnelとproxyを閉じ、`127.0.0.1`のローカル接続だけにする。
- 不要になったtoken、監査ログ、保存マクロ、connector登録を上の手順で削除する。
