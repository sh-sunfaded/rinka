# rinka 0.4.7 から 0.5.0 への移行草案

English: [MIGRATION-0.4-to-0.5.en.md](MIGRATION-0.4-to-0.5.en.md)

## 現在の状態

この `guide` は移行草案である。現行manifestは `0.5.0` で、A6の版上げは実施済みである。署名済み `0.5.0` XPI、AMO listing、releaseは存在しない。以下の手順を、公開済み `0.5.0` がすでにあるかのように実行しないこと。

対象は、0.4.7 release lineから、A1〜A6・B0〜B3・C1〜C11を累積したv0.5.0 candidateへ移る場合である。主な変更はFirefox 140以上、Go製native host、27工具、6項目の既定OFF同意、保存macro、response paging、Generic Linux installer、Nix package、汎用HTTPS診断、決定論的な未署名配布物である。実行時のNode.jsは不要だが、source buildにはGo 1.23以降とNode.js 22を使う。

## 移行前のbackup

1. ツールバーをOFFにし、native hostを停止する。
2. `~/.config/rinka/token`、`~/.config/rinka/macros.json`、`~/.config/rinka/audit.jsonl` と `.1` を、アクセス権を保ったlocal backupへコピーする。`token` と `macro` は0600を維持し、外部へ送らない。
3. `macro list` と `macro show` で保存名を確認する。`macro show` の既定表示は `mask` される。原文 `backup` が必要ならlocal fileを直接コピーし、`--reveal` の出力をissueやchatへ貼らない。
4. 現在のNative Messaging manifestとlauncher pathを記録する。repo直実行からinstall済み `command` へ移る場合は、旧登録を上書きする前に内容を確認する。

## Candidateのinstallと確認

この0.5.0 candidateの承認された `source` から次を実行する。

```sh
bash tools/test.sh
(cd native-host && go test ./...)
bash tools/build-host.sh
node --experimental-strip-types --no-warnings tools/build-distribution.ts /absolute/path/output
cd /absolute/path/output
sha256sum -c SHA256SUMS
```

`tools/test.sh` は保持したNode testとstyle検査だけを実行する。Go testと配布testは別の層で、同じsuiteの再実行ではない。

release candidateでは、別 `gate` の `SHA256SUMS.minisig` を `Minisign` で検証する。A6でも鍵生成と署名を行わない。

```sh
bash tools/install-host.sh
bash tools/install-host.sh --check
```

installerは `~/.local/lib/rinka/<version>/`、stable command `~/.local/bin/rinka-host`、Native Messaging manifest `~/.mozilla/native-messaging-hosts/rinka.json`を使う。既存manifestは1世代 `backup` され、sudoは使わない。Nix wrapperを使う場合は `RINKA_LAUNCHER` を絶対pathで指定する。

Firefox側は、承認された署名済みXPIへ更新する。現時点の未署名XPIを公開済み `release` へ偽って `install` しない。更新後は `about:addons` の権限と `Options` を確認し、`page_fill`、`Authorization`、`fetch_page`、4 areaの `storage` について必要なものだけをONにする。すべて既定OFFであり、更新時に同意が自動で引き継がれるとは仮定しない。

## 設定とデータの互換性

- `token` と `audit` の既定 `path` は変えない。未知の `RINKA_*` は起動拒否なので、旧環境変数を確認する。旧launcherの `RINKA_NODE` は使わず、repo直実行でbinaryを指定する場合は `RINKA_HOST_BIN` を絶対pathへ変更する。これはlauncherだけで消費し、hostへは渡さない。
- 保存 `macro` はv0.5.0 candidateで追加されたlocal plaintextである。0.4.7 release lineにmacro fileが無くても変換は不要である。fill値やtokenを含み得るため、backupと削除を分けて管理する。
- WRITE対象・origin guard、optional同意、area別同意は更新後も再確認する。dryRunは静的検査だけで、実stepとは同じ同意済みとみなさない。
- `RINKA_SLICE_CHARS`、`RINKA_MACRO_MAX_RESPONSE_BYTES`、`RINKA_MACRO_ADMIN` は新旧の既定が異なる場合がある。release notesと現在値を照合する。

## rollbackとuninstall

rollbackは自動では行わない。OFFへ戻し、以前の署名済みXPIと対応するnative hostを別途用意してから、backupを使って手動で戻す。新旧の設定形式に互換性があると仮定しない。

```sh
bash tools/install-host.sh --uninstall
```

`--uninstall` はhost登録と `launcher` を外すが、token、macro、audit、backupを保持する。これらを削除する場合は、host停止後に利用者が個別に判断する。拡張を削除するとFirefox側の拡張 `storage` も削除されるが、すでにVibe Workや `proxy` へ送信済みのデータまでは削除できない。

## 未実施の検収

実Nix build、Firefox観察、interactive field-test、0.4.7からの `update` と `rollback` の観察、独立 `review`、AMO validator、AMO manual review、署名済み `release` は未実施である。これらを通るまで「移行完了」または「配布完了」と呼ばない。
