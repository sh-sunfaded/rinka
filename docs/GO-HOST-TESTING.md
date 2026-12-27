# Go host testing / Goホストの試験

## Test gates are separate, not repeated scripts /検査gateを分け、scriptの繰り返しにしない

| Gate | Command or CI job | Current scope |
| --- | --- | --- |
| Retained Node suite | `bash tools/test.sh` | 51 Node tests plus TypeScript style checks |
| Go compile | CI `go-compile` | `go vet`, test compilation, and host build |
| Go behavior | CI `go-test` | 50 Go test functions |
| Distribution | CI `distribution-and-amo` | Host build, installer/distribution/release tests, two deterministic distribution builds, checksums, and AMO validation |
| Nix | CI `nix` | Nix build and launcher smoke with host override variables unset |

For a local source build with Go and Node.js installed, the corresponding commands are:

```sh
bash tools/test.sh
(cd native-host && go test ./...)
bash tools/build-host.sh
node --experimental-strip-types --no-warnings test/distribution-tests.ts
```

These are different layers, not the same suite rerun dozens of times. `tools/test.sh` does not rerun Go or distribution tests. The distribution suite includes the temporary-HOME installer round trip, so a separate installer command is not normally needed.

各gateは別の層を検査します。`tools/test.sh` はGo testや配布testを再実行せず、配布suiteにはtemporary HOMEによるinstaller往復も含まれます。同じ検査を数十回実行する運用ではありません。

## Current coverage boundary /現在のcoverage境界

- The Go suite has 50 test functions across 11 test files. It covers configuration and token permissions, Native Messaging framing, backend transport, MCP/HTTP authentication and Origin checks, capability and storage consent, tool guards, audit redaction, macro validation and storage, structured errors, and response limits.
- The retained Node suite has 51 tests. It covers extension and addon behavior, in-page consent and storage behavior, documentation, and packaging contracts. Host-only TypeScript suites were removed rather than claimed as ported.
- The counts are test-function counts, not assertion counts or one-to-one ports. Full behavioral equivalence between the old TypeScript host and the Go host is not yet claimed.
- At the cutover checkpoint, the retained Node suite passed 51/51 locally. The authoring sandbox has no Go toolchain or Go host binary, so local Go compile, Go test, and full distribution results are not claimed. GitHub Actions provides that evidence.

- Go suiteは11 fileの50 test functionで、config・token権限、Native Messaging framing、backend transport、MCP/HTTP認証とOrigin検査、capabilityとstorage consent、tool guard、監査redaction、macro、構造化error、応答上限を覆います。
- 保持したNode suiteは51 testで、拡張・addon・in-pageの同意とstorage、文書、包装の契約を検査します。Host専用のTypeScript suiteは移植したかのように見せず削除しました。
- この数はtest function数であり、assertion数や1対1の移植数ではありません。旧TypeScript hostとGo hostの完全な挙動同等性は現段階では主張しません。
- 切り替え時点では、保持したNode suiteがlocalで51/51 passしました。作成sandboxにはGo toolchainとGo host binaryがないため、localのGo compile・Go test・全配布testの成功は主張しません。これらの証拠はGitHub Actionsから取得します。

See the draft pull request checks for current CI status. Merge, signing, and release remain separate approvals.
