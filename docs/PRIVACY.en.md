# rinka privacy and data inventory

This document maps what the Firefox extension, native host, MCP responses, local files, and external connection paths read, where they send it, and where it remains.

The scope is the **current v0.5.0 implementation (A1 through A6, B0 through B3, and C1 through C11)**. Do not confuse the sections labeled "Current implementation" and "Planned (not implemented)". A planned feature does not mean that rinka currently collects that data.

Japanese: [PRIVACY.ja.md](PRIVACY.ja.md)

## Current implementation

### Data inventory

| Data | Examples | When it is read or sent | Main recipients | Local retention |
| --- | --- | --- | --- | --- |
| Browsing activity | Tab IDs, URLs, titles, history queries and results, navigation destinations | `list_tabs`, `search_history`, and tab operations | Native host and the Vibe Work client calling MCP | URLs and queries can remain in the audit log |
| Website content / activity | Page text, select options, elements, tables, screenshots, wait conditions, `fetch_url` and `fetch_page` response bodies | READ tool execution | Native host and the Vibe Work client calling MCP | Collected text and images are not written to the audit log |
| Form input and writes | URLs, selectors, click targets, `page_fill` values | WRITE tool execution | The target page in Firefox, with results returned to Vibe Work | Field counts and value byte lengths, not the values themselves |
| Storage | One `localStorage` / `sessionStorage` value for a specified key, one `document.cookie` value for a specified name, and one IndexedDB value for a specified database, store, and key (C3/C4/C5, opt-in per area) | `read_storage` execution | Native host and the Vibe Work client calling MCP | The tab ID, key name, area, and IndexedDB database/store, not the value |
| Fetch headers and cookies | `fetch_url` headers including `Authorization`, and cookies sent by the browser with `credentials: "include"` | `fetch_url`, the READ fetch fallback, and `fetch_page` | The specified target origin | `fetch_url` records header names and byte lengths, not values. `fetch_page` records only tab ID, request URL, and method |
| Macros | Inline steps in `run_macro` and named macro steps saved through C6/C7, which can contain fill values, header values, and C10 expectation values | Inline or saved-name execution, dry runs, local CLI use, C7 MCP management, and C9 response limiting | Real steps and results, including C9 truncation metadata, go through the native host and Vibe Work. C7 add definitions travel from the connected client to the native host, while list and masked show results return to the client | `run_macro` acceptance audit keeps only name, step count, and dryRun, not the cap value. C7 management audit also keeps only names and step counts, not step bodies. Saved macros remain as local plaintext in `~/.config/rinka/macros.json` (0600) |
| Local files and configuration | Bearer token, environment variables, native messaging registration, audit log, and C6/C7/C8 saved macros | Host startup, tool execution, local CLI/MCP management, and saved-name execution | The token is used for MCP authentication. Saved macros are read and written by the local CLI and MCP, and C8 resolves a saved name and reads it. MCP show sends masked values only | See "Retention and deletion" |

For `fetch_url`, header values arrive as Vibe Work arguments, pass through the native host and Firefox extension, and are sent to the specified target origin. Firefox can attach cookies to the target request according to its cookie settings. The fetch response body returns to Vibe Work in the MCP result.

C2 `fetch_page` uses the page principal in the specified tab's MAIN world to make a GET/HEAD request to an absolute http(s) URL that is same-origin with that tab. It fixes `credentials: "include"` and `redirect: "error"`, preserving the page's CORS, CSP, and cookie rules. Arbitrary headers, credential or redirect overrides, userinfo, POST, and extension-fetch fallback are rejected. Request and response origins are checked in-page, in the addon, and in the host. The audit records only tab ID, request URL, and method, never the response body or cookie values.

C3/C4 `read_storage` defaults an omitted area to `local`. A cookie key is a 1 to 200 character ASCII token and matches exactly and case-sensitively. Cookies are parsed only from `document.cookie`: split on `;`, remove leading spaces and tabs, and split at the first `=`. Value whitespace, additional `=`, and percent encoding are preserved without decoding. An empty value returns `exists:true` and `value:""`; an absent name returns `exists:false` and `value:null`. The parser rejects duplicate exact names and a matching element without `=` fail-closed because the value cannot be determined unambiguously. HttpOnly cookies, the cookies API, and cookie-related permissions are not used.

C5 `area:"indexeddb"` requires `database` and `store` in addition to `tabId`, `key`, and `area`. The key, database, and store are nonempty strings of 1 to 200 characters. Other areas reject database/store arguments, including explicit `undefined`, and unknown arguments are rejected. In the MAIN world, rinka checks only an exact name match in `indexedDB.databases()`. Rinka does not create a missing database; it returns `exists:false` and `value:null` without calling `open`. An existing database is opened without a version, the specified store is checked, and one direct `openCursor(key)` call in a readonly transaction reads the record. A missing store and missing `databases()` support are honest errors. An unexpected upgrade and a readonly transaction abort are also honest errors, and every opened database is closed on success, absence, and error paths. Record or store enumeration, cursor continuation, `getAll`, key ranges, writes, deletion, arbitrary JavaScript, the cookies API, new permissions, and fetch fallback are not used. Strings remain raw; other stored values are returned as `JSON.stringify` strings. An empty string exists, stored `null` becomes `"null"`, stored `undefined` and unserializable values are rejected, and an absent record returns `exists:false` and `value:null`. The existing 100000-character slice and host byte limit still apply.

The MCP response keeps exactly the existing five fields: `tab`, `key`, `exists`, `truncated`, and `value`. It does not add area, database, or store. The addon and host strictly match those locator fields against the request before the host creates the existing response shape. The host enforces area consent before backend calls and audit records, and the addon rechecks immediately before MAIN-world execution. Audit records contain only tab ID, key, area, and the IndexedDB database/store, never the value.

`websiteContent` includes page-derived text, elements, images, and storage values, not only URLs. `browsingActivity` includes tab and history operation data. `websiteActivity` covers interactions and activity on a page. `search_history` searches local Firefox history and does not send search terms to a third-party search provider, so it is classified as `browsingActivity`.

The current manifest declares `browsingActivity`, `websiteContent`, and `websiteActivity` in `data_collection_permissions.required`, and `personallyIdentifyingInfo` and `authenticationInfo` in `optional`. The former optional category can cover personal data in page text. The latter can cover Authorization headers, passwords, and tokens. Because rinka sends no telemetry, crash reports, or product improvement metrics, it does not declare the technical and interaction metrics category. Structured errors returned directly in response to a tool call are not telemetry.

**B2 enforces optional consent.** `personallyIdentifyingInfo` is the opt-in for all of `page_fill`, because the host cannot reliably determine from a selector alone whether a field is a password field. `authenticationInfo` is the opt-in for case-insensitive `Authorization` headers in `fetch_url`, for `page_fill` on hosts where `RINKA_SUDO_FILL` is enabled, and for all of `fetch_page`. Other `fetch_url` headers retain their existing behavior.

The `options_ui` page has six checkboxes, all OFF by default. The two B2 change handlers are user gestures that call `browser.permissions.request` / `remove({data_collection: [...]})`, making Firefox's permission state authoritative. The four C3/C4/C5 handlers store only independent booleans under `rinkaStorageArea.local`, `rinkaStorageArea.session`, `rinkaStorageArea.cookie`, and `rinkaStorageArea.indexeddb` in `browser.storage.local`. They do not overwrite another area from a stale read, so concurrent Options pages cannot resurrect revoked consent. Page storage values are never stored there. The background page rereads permission and all four area states when ready, when any changes, and immediately before sensitive commands. A generation check prevents stale asynchronous reads from overwriting newer state. It sends only capability and area names to the host. The host starts with none and enforces `requireCapability` / `requireStorageArea` before backend calls. The extension also rechecks immediately before real fetches, fills, `fetch_page`, and storage reads, and clears in-memory grants on disconnect.

`page_key` is a WRITE tool that dispatches `keydown`/`keyup` for a fixed 13-key vocabulary to `document.activeElement`, 1 to 20 times. Modifiers, browser reserved shortcuts such as F5, arbitrary JavaScript, and arbitrary strings are rejected at the host, addon, and in-page layers. Synthetic events have `isTrusted:false`; even when a page handler runs, form submission, text editing, and browser default actions are not guaranteed. The audit records tab ID, key, count, write flag, and pre-execution URL, never page body text.

Real `run_macro` steps use the same `callTool` path and enforcement. A `dryRun` does not call the browser backend; with a saved name it performs static validation only on the local macro file, so it requires neither optional consent nor area consent. Capability checks and audit records do not contain header values, fill values, or storage values. Real C3/C4/C5 macro steps also require area consent.

The C6 local CLI (`rinka-host.sh macro add NAME`, `macro list`, `macro show NAME`, `macro delete NAME`) saves named macros as local plaintext in `~/.config/rinka/macros.json` with mode 0600. Names match `^[a-z][a-z0-9_-]{0,63}$`, with at most 100 macros, 1 to 20 steps each, and 1MB total. Steps can contain fill values and tokens. `macro show` masks fill values and header values as `***` by default; only the explicit local `--reveal` option displays the original values. `macro delete NAME` deletes one macro, and deleting the file deletes all macros. Symlinks, permissions other than 0600, and corrupted files are rejected fail-closed. A lock and atomic replacement in the same directory handle concurrent updates.

C7 adds the MCP `macro_add`/`macro_list`/`macro_show`/`macro_delete` tools over the same storage path. `macro_list` and `macro_show` are READ. `macro_add` and `macro_delete` require both WRITE state and the default-OFF local administration guard `RINKA_MACRO_ADMIN=true`. There is no target browser tab, so browser target and origin guards do not apply and the browser backend is not called. Definitions for `macro_add` travel from the connected client to the native host and into the local file, while list and show results return to the client. `macro_show` always masks fill values and header values as `***` and rejects a `reveal` argument. `macro_list` returns only names, step counts, and modes. Audit records contain only names and step counts, not step bodies, fill/header values, or browser URLs. Save-time validation retains the C6 storage shape, name, and limit checks; it is not full `parseMacro` tool/args/label validation.

C8 named reference execution through the `run_macro` `macro` argument accepts exactly one of inline `steps` or a saved `macro` name, rejecting both, neither, and unknown arguments. The saved name is read from the local file through the same lock, 0600, symlink, and corruption checks, then passes full `parseMacro` tool/args/label validation before audit or browser backend activity. The default `dryRun:true` makes no backend call, and missing names and validation failures are rejected before audit. Only a real `dryRun:false` execution uses the original saved values for fill and header fields and passes them through the existing per-step `callTool` path. `macro_show` masking is unchanged, and `run_macro` acceptance audit records only the saved name, step count, and dryRun, not step bodies or fill/header values. Save-time `macro_add` validation still is not full static validation.

C9 `maxResponseBytes` caps the UTF-8 byte length of the `JSON.stringify` result for the `run_macro` result object at 1 to 67108864 bytes. `RINKA_MACRO_MAX_RESPONSE_BYTES` is the environment cap; unset and empty mean unlimited, and a call may select only an equal or smaller value. Non-overflow responses keep their existing shape. On overflow, post-aggregation limiting omits final `tabs` first, then retains only the longest prefix of complete step reports. It never cuts JSON values and returns `truncated`, `completedSteps`, `omittedSteps`, `totalSteps`, `maxResponseBytes`, and `tabsOmitted` when applicable. A cap too small for the metadata is rejected after saved-macro loading and full static validation, but before the acceptance audit and browser backend. The cap value is not added to the acceptance audit.

This is post-aggregation limiting, not execution cancellation or a memory/CPU cap. Omitted steps may already have executed, and their side effects are not rolled back. The outer MCP envelope is not capped; only results that are not omitted return to the client.

C10 `select_options` keeps the existing wrapped `content` and also returns `selectedValues`, `selectedTexts`, `optionCount`, and `selectionTruncated`. Selected values and option text therefore reach the native host and Vibe Work as structured fields too. The sum of the content JSON and aggregate JSON is subject to `RINKA_READ_MAX_BYTES`, and overflow is rejected. When eight selects are returned, any `optionCount > options.length`, or the existing 60-character cut applies, `selectionTruncated` is true; `run_macro` select expectations are evaluated only when it is false, using exact ordered array equality.

C10 `navigate_tab`, `reload_tab`, `go_back`, `go_forward`, `page_click`, `page_fill`, `page_scroll`, and `page_key` return the pre-operation `tab`, an immediately acquired `tabAfter`, and `navigation` to the native host and Vibe Work. `loading` means `pending`; only `complete` with a changed URL means `committed`; same-URL `complete` means `unknown`; and failure to acquire the after snapshot returns `tabAfter:null` with `unknown`. Transition `expect.urlContains` checks only a committed `tabAfter`. Pending, unknown, and null results fail the expectation and direct the user to `wait_tab`. `page_fill` can combine `valueLengths` and `urlContains`.

C10 expectation values can contain option text and URLs, so they remain in inline steps and saved-macro local plaintext. The acceptance audit still records only name, step count, and dryRun, not expectation values, option text, `tabAfter`, or `navigation`. Existing per-tool audits keep their previous pre-execution URL and argument summaries. C10 adds no new data category or manifest permission.

C11 `offset`/`limit` paginate the response body of `read_tab`, `fetch_url`, `fetch_page`, and `read_storage` in Unicode code point units. `RINKA_SLICE_CHARS` is the default and the cap of one page: default 100000, allowed range 1 to 1000000. `limit` defaults to `RINKA_SLICE_CHARS` and must be an integer between 1 and that value; `offset` must be a nonnegative safe integer. `truncated` and `nextOffset` are returned only for explicit paging or overflow, and ordinary non-overflow responses keep their existing shape. `read_storage` always keeps `truncated` for compatibility. The addon `page` metadata (offset, total, truncated, nextOffset) is checked fail-closed by the host against the request and the window length; only responses without metadata from older addons are sliced on the host side.

`RINKA_READ_MAX_BYTES` remains the final byte defense, and `truncated`/`nextOffset` are recomputed from the code points actually returned after the UTF-8 cut. Paging is not execution cancellation, a memory/CPU cap, or a rollback of side effects, and the outer MCP envelope is not capped. The acceptance audit keeps the existing argument summary and does not additionally record `offset`, `limit`, or the body. `run_macro` dryRun also statically validates paging arguments, while its acceptance audit remains name, step count, and dryRun only.

### Flows outside the browser

1. The Firefox extension passes requested tab data, page data, and operation results to the native host.
2. The native host creates `POST /mcp` MCP responses. The default URL is `http://127.0.0.1:8765/mcp`, protected by a Bearer token and Origin checks.
3. When Vibe Work calls a tool, its arguments and results reach Vibe Work. These can include URLs, page text, screenshots, history results, and storage values. For C7 `macro_add`, step definitions travel from the connected client to the native host, and `macro_list` plus masked `macro_show` results return to the client. For C8 `macro`, the saved name travels from the client to the native host; the whole saved file and unmasked show output are not sent automatically. Real step results return to the client through the existing tool paths. C10 select aggregates, `tabAfter`, `navigation`, and expectation results also return to the client. C9 does not send omitted step reports or final `tabs`; it returns truncation metadata instead, but does not undo browser-side side effects from omitted steps.
4. When the Vibe Work web client connects through Funnel or a proxy, this page data **leaves this machine** for an external service. Passing data to the local native host is not the end of the flow.

### Audit log boundary

The default audit log is `~/.config/rinka/audit.jsonl`. The design does not record page text collected by a tool, screenshots, storage values, `document.cookie` values, IndexedDB values, `page_fill` values, fetch header values, or `fetch_page` response bodies and cookie values. C7 macro management also excludes step bodies and fill/header values, keeping only names and step counts. C8 `run_macro` acceptance audit likewise records only the saved name, step count, and dryRun, not saved step bodies or original fill/header values. C10 also adds no expectation values, option text, `tabAfter`, or `navigation` to the acceptance audit. C11 likewise adds no `offset` or `limit`. Local administration entries have no browser pre-execution URL.

However, arguments can be recorded, including URLs, history queries, selectors, and `wait_tab` `textContains` values. Strings are truncated to 200 characters, and write operations include the URL captured before execution. Therefore, do not claim that no page-derived string can ever appear in the audit log.

## External connection paths

### Tailscale Funnel (recommended remote path)

`tailscale funnel --bg 8765` lets the Vibe Work web client reach the local host through Tailscale. Request arguments, including the Bearer token, travel from the external client to this machine. Tool results, including page data, flow in the reverse direction and leave this machine for the external client.

Closing Funnel disables this path. This repository cannot control how long Tailscale or Vibe Work retains connection metadata or content. Check each service's settings and deletion controls.

### Generic HTTPS proxy

A generic HTTPS proxy is another path only when the user explicitly configures one. Require TLS and Bearer authentication, and confirm with the operator that Bearer tokens, page text, and header values will not be retained in access logs before using it.

This repository can neither inspect nor delete proxy-side logs. HTTPS alone does not mean that content is not retained.

### cron_relay

`cron_relay` is an option for maintaining connector registration. It is not a substitute upstream path for page data. Keep it limited to registration maintenance rather than also using it for tool results. If the registration configuration gives it the Bearer token, confirm that the relay receives that token.

## Retention and deletion

| Item | Default location and protection | Retention and deletion |
| --- | --- | --- |
| Bearer token | `~/.config/rinka/token`. The file must have 0600-equivalent permissions. Environment variables and `RINKA_TOKEN_PATH` can change this | Stop the host, delete the file, and regenerate the token to invalidate the old one. Also remove it from any environment where it was placed |
| Audit log | `~/.config/rinka/audit.jsonl`. Mode 0600 is enforced on new files, existing files, and rotated generations | At 64KB (65,536 bytes), it rotates to `.1` and keeps one generation. `RINKA_AUDIT_PATH` can change the path. Stop the host, then delete the main file and `.1` |
| Native messaging registration | Registration file and host launcher that connect Firefox to the host | Remove the registration file and launcher when uninstalling |
| Storage area consent | Only the `rinkaStorageArea.local`, `rinkaStorageArea.session`, `rinkaStorageArea.cookie`, and `rinkaStorageArea.indexeddb` booleans in Firefox `browser.storage.local`; no page storage values | Switching OFF in Options writes false. Uninstalling the extension removes its extension storage |
| Saved macros | `~/.config/rinka/macros.json`. The C6/C7/C8 local CLI, MCP, and saved-name execution enforce mode 0600. This is local plaintext and can contain fill values and tokens | Delete one with `rinka-host.sh macro delete NAME` or MCP `macro_delete`, or delete the file to remove all macros. If `RINKA_MACROS_PATH` changes the location, delete that file too |

Rotation and file deletion do not guarantee secure erasure from backups, Copy-on-Write filesystems, or SSD residual data. Firefox history, cookies, and site data are separate from the rinka audit log and are managed through Firefox settings.

Data on Vibe Work, Tailscale, a proxy, or `cron_relay` requires that service's connector, session, and log deletion controls. Deleting local files does not necessarily delete data already sent to a remote service.

## Planned (not implemented)

There are no additional planned features at present. Future design inputs must be labeled **not implemented in the current v0.5.0 (A1 through A6, B0 through B3, and C1 through C11)**, without implying that their values are collected now. Every implementing change must update the code, manifest, this document, and `test/distribution-tests.ts` together.
Introduce additional read capabilities through opt-in and visible permissions in the same change. Do not collect a new data category by default. **B2/C3/C4/C5 enforces consent only for the current `page_fill`, `Authorization` header, `fetch_page`, local/sessionStorage, `document.cookie`, and IndexedDB features. It does not add consent toggles ahead of future planned features.**

## User controls

- Switch the toolbar icon to OFF to stop the extension's native host.
- Separate READ and WRITE, and combine WRITE with target-origin checks, the sudo allowlist, and automatic fallback. Use MCP macro addition and deletion only when the default-OFF `RINKA_MACRO_ADMIN` guard is explicitly enabled locally.
- Minimize Firefox host permissions and the URLs, keys, and headers passed to each tool.
- On the Options page, enable only the consent needed for the `page_fill`, `Authorization` header, `fetch_page`, local/sessionStorage, `document.cookie`, or IndexedDB features you use, and switch it off when no longer needed. All six are OFF by default.
- To avoid remote connections, close Funnel and proxies and use only the `127.0.0.1` local connection.
- Delete unneeded tokens, audit logs, saved macros, and connector registrations using the steps above.
