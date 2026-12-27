# Go host testing / Goホストの試験

## One consolidated command / 1コマンドに集約

```sh
bash tools/test.sh
```

This single entrypoint runs, in order:

1. `go test ./native-host/src` for the Go host.
2. `gofmt -l native-host/src` and fails if formatting is needed.
3. One `tools/build-host.sh` build of `native-host/bin/rinka-host`.
4. `node --experimental-strip-types --no-warnings test/run-tests.ts` for the retained extension, documentation, installer, and distribution suites.
5. `bash tools/ts-style-check.sh` for the retained TypeScript build and test tools.

GitHub Actions separately builds the distribution twice and compares the binary and archives, then builds the Nix package and runs its macro-list smoke check. These are different release gates, not repeated manual test scripts.

このentrypointが、Go test、gofmt、host binaryの1回build、保持した拡張・文書・installer・配布test、style検査を順に実行します。CIでは別gateとして、配布物を2回buildしてbinaryとarchiveを比較し、Nix packageのbuildとmacro list smokeを検査します。手動scriptを数十回実行する運用ではありません。

## Current coverage boundary / 現在のcoverage境界

- The 15 TypeScript runtime files have been replaced by 15 Go source files. The 27 tool definitions remain in the reviewed JSON catalog.
- The Go suite currently has 17 test functions. It covers configuration and token permissions, native framing, tool registration, backend transport and response validation, MCP/HTTP authentication and Origin checks, tool guards, macro dry-run behavior, and macro-store masking and deletion.
- The old host-dependent TypeScript suites were removed rather than claimed as ported. Retained Node suites still cover extension JavaScript and distribution behavior. Full behavioral equivalence is therefore not yet claimed.
- The authoring sandbox has no Go toolchain. Compile and Go-test evidence must come from GitHub Actions; a local JavaScript syntax check is not evidence that the Go host compiled.

- 15本のTypeScript runtime fileを15本のGo source fileへ置き換え、27工具の定義はreview済みJSON catalogに保持しています。
- 現在のGo suiteは17 test functionで、configとtoken権限、native framing、工具登録、backend transportと応答validation、MCP/HTTPの認証とOrigin検査、工具guard、macro dry-run、macro storeのmaskと削除を覆います。
- 旧host依存TypeScript suiteは、移植したかのように見せず削除しました。Node suiteには拡張JavaScriptと配布挙動の検査が残ります。したがって、現段階では挙動の完全な同等性を主張しません。
- 作成sandboxにはGo toolchainがありません。compileとGo testの証拠はGitHub Actionsから取得します。localのJavaScript syntax checkをGoのcompile証拠にはしません。

See the draft pull request checks for current CI status. Merge and release remain separate approvals.
