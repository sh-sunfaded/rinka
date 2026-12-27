# rinka migration draft from 0.4.7 to 0.5.0

Japanese: [MIGRATION-0.4-to-0.5.ja.md](MIGRATION-0.4-to-0.5.ja.md)

## Current status

This is a migration draft. The current manifest is `0.5.0`, and the A6 version bump is implemented. No signed `0.5.0` XPI, AMO listing, or release exists. Do not follow these steps as though `0.5.0` were already published.

The guide covers migration from the 0.4.7 release line to a v0.5.0 candidate containing A1 through A6, B0 through B3, and C1 through C11. Major changes are Firefox 140 or later, a Go native host, 27 tools, six OFF-by-default consent choices, saved macros, response paging, a Generic Linux installer, a Nix package, generic HTTPS diagnostics, and deterministic unsigned distribution artifacts. Runtime Node.js is no longer needed, but source builds use Go 1.23 or later and Node.js 22.

## Backup before migration

1. Switch the toolbar to OFF and stop the native host.
2. Copy `~/.config/rinka/token`, `~/.config/rinka/macros.json`, `~/.config/rinka/audit.jsonl`, and `.1` to a local backup while preserving permissions. Keep the token and macros at 0600 and do not send them anywhere.
3. Check saved names with `macro list` and `macro show`. The default show output is masked. If an original-value backup is necessary, copy the local file directly and never paste `--reveal` output into issues or chat.
4. Record the current Native Messaging manifest and launcher path. Review the old registration before replacing a repo-direct launcher with the installed command.

## Candidate installation and checks

Run the following from an approved source tree for this 0.5.0 candidate:

```sh
bash tools/test.sh
(cd native-host && go test ./...)
bash tools/build-host.sh
node --experimental-strip-types --no-warnings tools/build-distribution.ts /absolute/path/output
cd /absolute/path/output
sha256sum -c SHA256SUMS
```

`tools/test.sh` runs only the retained Node tests and style checks. Go tests and distribution tests cover separate layers; they are not repeated runs of the same suite.

At the release-candidate gate, verify the separately produced `SHA256SUMS.minisig` with Minisign. A6 generates neither keys nor signatures.

```sh
bash tools/install-host.sh
bash tools/install-host.sh --check
```

The installer uses `~/.local/lib/rinka/<version>/`, the stable command `~/.local/bin/rinka-host`, and `~/.mozilla/native-messaging-hosts/rinka.json`. It keeps one generation of an existing manifest backup and does not use sudo. For a Nix wrapper, set `RINKA_LAUNCHER` to an absolute path.

Update Firefox only with an approved signed XPI. Do not represent the current unsigned XPI as a published release. After the update, review `about:addons` permissions and Options. Enable only the required choices for `page_fill`, `Authorization`, `fetch_page`, and the four storage areas. All are OFF by default; do not assume consent carries over automatically.

## Settings and data compatibility

- Default token and audit paths are unchanged. Unknown `RINKA_*` variables are rejected, so review the old environment. Legacy `RINKA_NODE` is not used. For repo-direct execution with a specific binary, use an absolute `RINKA_HOST_BIN` path instead. The launcher consumes it and does not pass it to the host.
- Saved macros are local plaintext introduced in the v0.5.0 candidate. No conversion is needed when the 0.4.7 release line has no macro file. They can contain fill values or tokens, so manage backup and deletion separately.
- Recheck WRITE target and origin guards, optional consent, and per-area consent after updating. A dryRun is static validation only and must not be treated as consent for a real step.
- Defaults for `RINKA_SLICE_CHARS`, `RINKA_MACRO_MAX_RESPONSE_BYTES`, and `RINKA_MACRO_ADMIN` can differ between versions. Compare the release notes with current values.

## Rollback and uninstall

Rollback is not automatic. Return to OFF, obtain the previous signed XPI and its matching native host separately, and use the backup for a manual rollback. Do not assume old and new configuration formats are compatible.

```sh
bash tools/install-host.sh --uninstall
```

`--uninstall` removes the host registration and launcher but preserves the token, macros, audit logs, and backups. Delete those separately only after stopping the host and making an explicit choice. Removing the extension removes its Firefox extension storage, but cannot delete data already sent to Vibe Work or a proxy.

## Verification still not implemented

The real Nix build, Firefox observation, interactive field tests, update and rollback observation from 0.4.7, independent review, AMO validator, AMO manual review, and signed release remain unrun. Do not call the migration or distribution complete until those gates pass.
