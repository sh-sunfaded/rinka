# rinka(燐火)

[English](README.md) | 日本語

AIからFirefoxを読み取り・操作できるようにするMCPサーバーです。[Vibe Work](https://vibe.mistral.ai) のCustom MCP Connectorから、ふだん使っているFirefoxのタブや履歴を扱えます。

## できること

- **読み取り**: タブ一覧、ページ本文、スクリーンショット、履歴検索、表やフォームの内容
- **書き込み**: タブを開く・閉じる、ページ移動、クリック、フォーム入力、スクロール
- **マクロ**: 複数の操作をまとめて実行

全27ツールの一覧は[リファレンス](docs/REFERENCE.ja.md)にあります。

## 使い方の基本

ツールバーのアイコンを押すたびに、3つの状態が切り替わります。

| 状態 | AIができること |
| --- | --- |
| OFF | なし。サーバー自体が動いていません |
| READ | 読み取りだけ |
| WRITE | 読み取りと書き込み。30分書き込みがなければREADに戻ります |

書き込みはすぐに実行され、取り消せません。書き込めるのは、rinkaが開いたタブと、WRITEにした時に表示していたタブだけです。

## セットアップ

LinuxとFirefox 140以降が必要です。native hostはGo製binaryなので、実行時にNode.jsは不要です。sourceからbuildするにはGo 1.23以降が必要で、拡張・配布工具はNode.js 22を使います。npmの依存packageはありません。

1. ホストをインストールします。

   ```sh
   git clone https://github.com/sh-sunfaded/rinka
   cd rinka
   bash tools/install-host.sh
   ```

2. Firefoxの `about:debugging` →「このFirefox」→「一時的なアドオンを読み込む」で、`extension/manifest.json` を選びます。この方法で入れた拡張は、Firefoxを再起動すると消えます。
3. `about:addons` → rinka →「権限」で、すべてのウェブサイトへのアクセスを許可します。
4. アイコンを押してREADにします。
5. MCPクライアントに `http://127.0.0.1:8765/mcp` を登録します。認証はBearerトークンで、値は `~/.config/rinka/token` にあります。

クラウドで動くクライアントから使うには、Tailscale FunnelなどのHTTPS経路が別に必要です。つながらない時は `~/.local/bin/rinka-host check` で原因を調べられます。

## 注意

- 読み取ったページの内容は、接続したAIサービスに送られます。詳しくはプライバシー文書([日本語](docs/PRIVACY.ja.md) / [English](docs/PRIVACY.en.md))を読んでください。
- フォーム入力、ページ内のfetch、保存データの読み取りなどは、拡張の設定画面で許可するまで使えません。
- プライベートウィンドウは対象外です。
- クリックやキー入力は合成イベントなので、反応しないサイトがあります。

## 開発

```sh
bash tools/test.sh
```

環境変数、Nixでの導入、配布物の作り方は[リファレンス](docs/REFERENCE.ja.md)にあります。`tools/test.sh` は保持したNode testとstyle検査を1回だけ実行します。Go testと配布検査は別のCI gateで、coverageの境界は[Goホストの試験](docs/GO-HOST-TESTING.md)に記載しています。

## ライセンス

[Apache-2.0](LICENSE)
