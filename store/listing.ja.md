# rinka 日本語 AMO listing

- 状態: 承認済み文言。AMO申請済みではない
- Category: `Web Development`（第二categoryは使わない）
- nameとAdd-on URLの空き: 未確認。申請前に確認する
- release gate: Privacyリンクを承認済みrelease tagへ差し替え、実Nix build、Firefox観察、AMO validator、reviewer manual reviewを通す

## 日本語 listing

### Name

rinka（燐火）

### Summary

FirefoxとVibe Workをnative host経由で繋ぐMCP橋。OFF/READ/WRITE切替、27工具、保存マクロに対応。native hostと手動設定が必須。Linux/NixOS・Firefox 140以上。

### Description

FirefoxをVibe WorkのCustom MCP Connectorへ繋ぐ、native host必須の橋です。

- ツールバーでOFF／READ／WRITEを切替え、読み取り13工具・書き込み13工具・マクロ1工具を状態で制御します
- 名前付きマクロをlocal CLIとMCPで管理でき、dry runとステップ毎のガードに対応します
- 支持対象はGeneric LinuxとNix/NixOSです。Windows、macOS、Androidは今回の対象外です
- Firefox 140以上と、native hostの手動install・設定が必要です
- タブ情報、ページ本文、スクリーンショット、ストレージ値などは、工具の呼び出しに応じてnative hostとVibe Workへ渡ります
- FunnelやHTTPS proxyを使うremote接続では、ページデータが自機から外部へ送信されます
- `page_fill`、`Authorization`、`fetch_page`、4 areaのストレージは既定OFFで、必要なものだけを個別に有効化します
- 任意JS評価工具は作らず、WRITEの対象・origin guardを維持します
- 監査ログにはページ本文・スクリーンショット・ストレージ値・fill値・header値を記録しませんが、URL、履歴検索語、selector、`wait_tab`の条件などは記録され得ます

合成イベントは `isTrusted:false` で、サイトによっては動作しません。マクロの応答上限とページ分割は実行取消しや副作用の巻き戻しではありません。

Privacy policy、support、license:

- [日本語Privacy](https://github.com/sh-sunfaded/rinka/blob/883f40affab346c4f4206bad2b05d2dddc65bfa0/docs/PRIVACY.ja.md)
- [Support: GitHub Issues](https://github.com/sh-sunfaded/rinka/issues)
- Apache-2.0
