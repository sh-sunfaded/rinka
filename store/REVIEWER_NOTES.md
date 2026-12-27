# rinka AMO reviewer notes

## Status and scope

These notes describe the current source tree at version 0.5.0. The A6 version bump is implemented. This candidate does not submit to AMO, run AMO validator, create a signed release, or claim that name and Add-on URL availability is confirmed.

Rinka requires a native host and manual configuration. Target platforms are Generic Linux and Nix/NixOS with Firefox 140 or later. Windows, macOS, and Android are outside this release's scope. Installing only the extension does not provide a working bridge.

## Architecture and data flow

```text
Vibe Work Custom MCP Connector
  | HTTP + Bearer, localhost or an explicitly configured HTTPS path
  v
native host (Go)
  | Native Messaging over stdio
  v
Firefox MV3 extension
  | WebExtension APIs and fixed injected functions
  v
selected tab
```

The default MCP endpoint is `http://127.0.0.1:8765/mcp`. OFF disconnects Native Messaging so Firefox stops the host process. READ is the default. WRITE requires the target-tab and entry-origin guards and falls back to READ automatically.

Tool arguments and results can reach the native host and Vibe Work. Remote connections through Tailscale Funnel or a generic HTTPS proxy send page data away from the machine; page data leaves this machine in that configuration. `cron_relay` is only an optional registration-maintenance path, not a replacement upstream data path.

## Permissions

| Permission | Reason and boundary |
| --- | --- |
| `<all_urls>` host permission | Allows the extension to read or operate on the user-selected http/https tab. WRITE target and origin guards, http/https checks, and fail-closed errors remain in force. It does not grant arbitrary JavaScript evaluation. |
| `tabs` | Lists tab ID, URL, title, and active state, and supports explicit tab navigation and lifecycle tools. |
| `scripting` | Runs fixed, self-contained functions in a selected tab. No function body is accepted from an MCP caller. |
| `history` | Searches Firefox history through `browser.history.search`. Rinka does not read `places.sqlite` directly. |
| `nativeMessaging` | Connects the extension to the local Go native host over stdio. |
| `storage` | Persists the four independent storage-area consent booleans. The two data-collection consent choices use the Firefox permissions API. No page storage value is saved in extension storage. |

The manifest does not request the `cookies` permission. HttpOnly cookies are not read. Private browsing is disallowed by `incognito: "not_allowed"`.

## Fixed injected functions and no arbitrary execution

The named fixed functions live in `extension/page-functions.js`, which the manifest loads before `extension/background.js`. They are `clickFunc`, `fillFunc`, `scrollFunc`, `keyFunc`, `selectsFunc`, `probeFunc`, `tablesFunc`, `storageFunc`, `indexedDbStorageFunc`, and `fetchPageFunc`. Rinka also uses fixed inline functions for page reading, wait polling, and history back/forward navigation. Screenshot capture uses the WebExtension tab-capture API rather than an injected general-purpose function.

There is no arbitrary function execution from MCP arguments and no `page_evaluate` tool. Macro calls are limited to the existing tool vocabulary and pass through static validation plus the same per-step mode, target, origin, capability, and audit checks. `fetch_page` is same-origin GET/HEAD only and preserves page CORS, CSP, cookie, and redirect rules.

## Consent and data collection

The manifest declares required `browsingActivity`, `websiteContent`, and `websiteActivity`, plus optional `personallyIdentifyingInfo` and `authenticationInfo`. It does not declare technical or interaction telemetry.

All six Options checkboxes are OFF by default. `page_fill`, case-insensitive `Authorization` headers, sudo-host fills, `fetch_page`, and the local/session/cookie/IndexedDB storage areas require individual opt-in. The addon rechecks immediately before sensitive execution, and the native host independently enforces consent before backend calls and audit records. A macro `dryRun` performs static validation without browser backend calls or data collection; real steps require the same consent.

## Audit and retention boundary

Audit logs exclude page bodies, screenshots, storage values, fill values, header values, fetch response bodies, and cookie values. Macro management and acceptance records keep only the permitted name, step count, mode, or `dryRun` fields.

The boundary is not a claim that no page-derived string is stored. URLs, history queries, selectors, and `wait_tab` conditions can be retained in the local audit log. Saved macros are local plaintext in `~/.config/rinka/macros.json` with mode 0600 and can contain fill values or tokens. `macro_show` always masks fill and header values over MCP. Retention and deletion are documented in the privacy policies.

## Reviewable source and reproducible build

The source ZIP contains the extension, native host, tests, store listings, reviewer notes, migration guides, privacy policies, SVG screenshot sources, and build scripts. Generated icon and screenshot PNG files, local tokens, audit logs, macros, settings, private keys, `dist`, and the selected output directory are excluded.

The native host uses only the Go 1.23 standard library and runs without Node.js. Node.js 22 standard-library modules are used for retained tests and packaging; no npm install, minifier, remote code, or obfuscation is used. Building the host requires Go 1.23 or later.

```sh
bash tools/test.sh
(cd native-host && go test ./...)
bash tools/build-host.sh
node --experimental-strip-types --no-warnings tools/build-distribution.ts /absolute/path/output
cd /absolute/path/output
sha256sum -c SHA256SUMS
```

The first command runs the retained Node tests and style checks. Go tests and distribution checks are separate gates, not repeated runs of one suite.

The builder creates an unsigned XPI, native-host tar.gz, reviewable source ZIP, and `SHA256SUMS`. Archive order and metadata are fixed. `SHA256SUMS.minisig` is a separate manual Minisign release gate; this candidate generates no key and no signature.

Screenshot PNGs can be reproduced from the committed SVG sources:

```sh
node --experimental-strip-types --no-warnings tools/build-screenshots.ts /absolute/path/screenshots
```

These 1280x800 images contain dummy data and are labeled `NOT FIREFOX OBSERVATION`. They are schematic previews, not proof of browser testing. Final images must be captured or approved through Firefox observation before AMO submission.

## Known limitations and remaining release gates

- Synthetic events have `isTrusted:false` and may not trigger every site handler or browser default action.
- Macro response limits and response paging do not cancel execution and do not roll back side effects. The outer MCP envelope is not covered by the macro result cap.
- Unloaded or invisible tabs and built-in viewers can reject scripting or capture. `fetch_page` can still be blocked by page CORS/CSP rules.
- IndexedDB reading requires `indexedDB.databases()` and reads only one specified record. It does not create a missing database.
- Generic HTTPS proxies are best-effort user-selected paths; rinka cannot inspect or delete proxy-side logs.
- The real Nix build, Firefox observation, interactive field tests, update and rollback observation, independent review, AMO validator, and AMO manual review remain unrun.
- Name and Add-on URL availability is unconfirmed. Privacy links in the approved listing draft must move to the approved release tag before submission.

Support is best-effort through GitHub Issues. License: Apache-2.0. See [support](SUPPORT.md), [Japanese listing](listing.ja.md), [English listing](listing.en.md), [Japanese privacy](../docs/PRIVACY.ja.md), [English privacy](../docs/PRIVACY.en.md), and [license](../LICENSE).
