# rinka privacy and data inventory

This document maps what the Firefox extension, native host, MCP responses, local files, and external connection paths read, where they send it, and where it remains.

The scope is the **current v0.4.7 + A1/B0/B1/B2/C1/C2/C3/C4 implementation** and features planned for v0.5.0. Do not confuse the sections labeled "Current implementation" and "Planned (not implemented)". A planned feature does not mean that rinka currently collects that data.

Japanese: [PRIVACY.ja.md](PRIVACY.ja.md)

## Current implementation

### Data inventory

| Data | Examples | When it is read or sent | Main recipients | Local retention |
| --- | --- | --- | --- | --- |
| Browsing activity | Tab IDs, URLs, titles, history queries and results, navigation destinations | `list_tabs`, `search_history`, and tab operations | Native host and the Vibe Work client calling MCP | URLs and queries can remain in the audit log |
| Website content / activity | Page text, select options, elements, tables, screenshots, wait conditions, `fetch_url` and `fetch_page` response bodies | READ tool execution | Native host and the Vibe Work client calling MCP | Collected text and images are not written to the audit log |
| Form input and writes | URLs, selectors, click targets, `page_fill` values | WRITE tool execution | The target page in Firefox, with results returned to Vibe Work | Field counts and value byte lengths, not the values themselves |
| Storage | One `localStorage` / `sessionStorage` value for a specified key and one `document.cookie` value for a specified name (C3/C4, opt-in per area) | `read_storage` execution | Native host and the Vibe Work client calling MCP | The tab ID, key name, and area, not the value |
| Fetch headers and cookies | `fetch_url` headers including `Authorization`, and cookies sent by the browser with `credentials: "include"` | `fetch_url`, the READ fetch fallback, and `fetch_page` | The specified target origin | `fetch_url` records header names and byte lengths, not values. `fetch_page` records only tab ID, request URL, and method |
| Macros | Currently inline steps supplied in a `run_macro` request | Execution or dry run | Native host; each step result goes to Vibe Work | Name, step count, and dryRun only, not the step bodies |
| Local files and configuration | Bearer token, environment variables, native messaging registration, audit log | Host startup and tool execution | The token is used for MCP authentication | See "Retention and deletion" |

For `fetch_url`, header values arrive as Vibe Work arguments, pass through the native host and Firefox extension, and are sent to the specified target origin. Firefox can attach cookies to the target request according to its cookie settings. The fetch response body returns to Vibe Work in the MCP result.

C2 `fetch_page` uses the page principal in the specified tab's MAIN world to make a GET/HEAD request to an absolute http(s) URL that is same-origin with that tab. It fixes `credentials: "include"` and `redirect: "error"`, preserving the page's CORS, CSP, and cookie rules. Arbitrary headers, credential or redirect overrides, userinfo, POST, and extension-fetch fallback are rejected. Request and response origins are checked in-page, in the addon, and in the host. The audit records only tab ID, request URL, and method, never the response body or cookie values.

C3/C4 `read_storage` accepts exactly `tabId`, `key`, and `area`. An omitted area defaults to `local`; areas other than `local`, `session`, and `cookie`, and unknown arguments, are rejected. A cookie key is a 1 to 200 character ASCII token and matches exactly and case-sensitively. It reads one specified item in the MAIN world, with no enumeration, writes, fetch fallback, or arbitrary JavaScript. Cookies are parsed only from `document.cookie`: split on `;`, remove leading spaces and tabs, and split at the first `=`. Value whitespace, additional `=`, and percent encoding are preserved without decoding. An empty value returns `exists:true` and `value:""`; an absent name returns `exists:false` and `value:null`. The parser rejects duplicate exact names and a matching element without `=` fail-closed because the value cannot be determined unambiguously. HttpOnly cookies, the cookies API, and cookie-related permissions are not used. The MCP response shape is unchanged, and the addon and host strictly validate tab ID, key, area, value, exists, and truncated. The host enforces area consent before backend calls and audit records, and the addon rechecks immediately before MAIN-world execution. Audit records contain only tab ID, key, and area, never the value.

`websiteContent` includes page-derived text, elements, images, and storage values, not only URLs. `browsingActivity` includes tab and history operation data. `websiteActivity` covers interactions and activity on a page. `search_history` searches local Firefox history and does not send search terms to a third-party search provider, so it is classified as `browsingActivity`.

The current manifest declares `browsingActivity`, `websiteContent`, and `websiteActivity` in `data_collection_permissions.required`, and `personallyIdentifyingInfo` and `authenticationInfo` in `optional`. The former optional category can cover personal data in page text. The latter can cover Authorization headers, passwords, and tokens. Because rinka sends no telemetry, crash reports, or product improvement metrics, it does not declare the technical and interaction metrics category. Structured errors returned directly in response to a tool call are not telemetry.

**B2 enforces optional consent.** `personallyIdentifyingInfo` is the opt-in for all of `page_fill`, because the host cannot reliably determine from a selector alone whether a field is a password field. `authenticationInfo` is the opt-in for case-insensitive `Authorization` headers in `fetch_url`, for `page_fill` on hosts where `RINKA_SUDO_FILL` is enabled, and for all of `fetch_page`. Other `fetch_url` headers retain their existing behavior.

The `options_ui` page has five checkboxes, all OFF by default. The two B2 change handlers are user gestures that call `browser.permissions.request` / `remove({data_collection: [...]})`, making Firefox's permission state authoritative. The three C3/C4 handlers store only independent booleans under `rinkaStorageArea.local`, `rinkaStorageArea.session`, and `rinkaStorageArea.cookie` in `browser.storage.local`. They do not overwrite another area from a stale read, so concurrent Options pages cannot resurrect revoked consent. Page storage values are never stored there. The background page rereads permission and all three area states when ready, when any changes, and immediately before sensitive commands. A generation check prevents stale asynchronous reads from overwriting newer state. It sends only capability and area names to the host. The host starts with none and enforces `requireCapability` / `requireStorageArea` before backend calls. The extension also rechecks immediately before real fetches, fills, `fetch_page`, and storage reads, and clears in-memory grants on disconnect.

`page_key` is a WRITE tool that dispatches `keydown`/`keyup` for a fixed 13-key vocabulary to `document.activeElement`, 1 to 20 times. Modifiers, browser reserved shortcuts such as F5, arbitrary JavaScript, and arbitrary strings are rejected at the host, addon, and in-page layers. Synthetic events have `isTrusted:false`; even when a page handler runs, form submission, text editing, and browser default actions are not guaranteed. The audit records tab ID, key, count, write flag, and pre-execution URL, never page body text.

Real `run_macro` steps use the same `callTool` path and enforcement. A `dryRun` performs static validation only and collects no data, so it requires neither optional consent nor area consent. Capability checks and audit records do not contain header values, fill values, or storage values. Real C3/C4 macro steps also require area consent. B2/C3/C4 does not add a toggle ahead of implementation for IndexedDB.

### Flows outside the browser

1. The Firefox extension passes requested tab data, page data, and operation results to the native host.
2. The native host creates `POST /mcp` MCP responses. The default URL is `http://127.0.0.1:8765/mcp`, protected by a Bearer token and Origin checks.
3. When Vibe Work calls a tool, its arguments and results reach Vibe Work. These can include URLs, page text, screenshots, history results, and storage values.
4. When the Vibe Work web client connects through Funnel or a proxy, this page data **leaves this machine** for an external service. Passing data to the local native host is not the end of the flow.

### Audit log boundary

The default audit log is `~/.config/rinka/audit.jsonl`. The design does not record page text collected by a tool, screenshots, storage values, `document.cookie` values, `page_fill` values, fetch header values, or `fetch_page` response bodies and cookie values.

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
| Audit log | `~/.config/rinka/audit.jsonl`. New files are created as 0600 | At 64KB (65,536 bytes), it rotates to `.1` and keeps one generation. `RINKA_AUDIT_PATH` can change the path. Stop the host, then delete the main file and `.1` |
| Native messaging registration | Registration file and host launcher that connect Firefox to the host | Remove the registration file and launcher when uninstalling |
| Storage area consent | Only the `rinkaStorageArea.local` and `rinkaStorageArea.session` booleans in Firefox `browser.storage.local`; no page storage values | Switching OFF in Options writes false. Uninstalling the extension removes its extension storage |
| Saved macros | Not created currently. Inline steps are not persisted; they exist in the request and runtime memory | See the planned `~/.config/rinka/macros.json` below |

Rotation and file deletion do not guarantee secure erasure from backups, Copy-on-Write filesystems, or SSD residual data. Firefox history, cookies, and site data are separate from the rinka audit log and are managed through Firefox settings.

Data on Vibe Work, Tailscale, a proxy, or `cron_relay` requires that service's connector, session, and log deletion controls. Deleting local files does not necessarily delete data already sent to a remote service.

## Planned (not implemented)

The following are design inputs for v0.5.0 and later. Only features **not implemented in the current v0.4.7 + A1/B0/B1/B2/C1/C2/C3/C4** are listed, and this section does not say that these values are collected now. Every implementing change must update the code, manifest, this document, and `test/distribution-tests.ts` together.

- **IndexedDB**: Read one record for a user-specified database, store, and key. Do not create a missing database and do not make scanning every store the default.
- **Saved macros**: The proposal is local plaintext in `~/.config/rinka/macros.json` with mode 0600. Fill values and tokens can be present, so storage, listing, MCP transmission during use, and deletion must be explicit before implementation. This file is not created currently.
Introduce additional read capabilities through opt-in and visible permissions in the same change. Do not collect a new data category by default. **B2/C3/C4 enforces consent only for the current `page_fill`, `Authorization` header, `fetch_page`, local/sessionStorage, and `document.cookie` features. It does not add consent toggles ahead of the planned features above.**

## User controls

- Switch the toolbar icon to OFF to stop the extension's native host.
- Separate READ and WRITE, and combine WRITE with target-origin checks, the sudo allowlist, and automatic fallback.
- Minimize Firefox host permissions and the URLs, keys, and headers passed to each tool.
- On the Options page, enable only the consent needed for the `page_fill`, `Authorization` header, `fetch_page`, local/sessionStorage, or `document.cookie` features you use, and switch it off when no longer needed. All five are OFF by default.
- To avoid remote connections, close Funnel and proxies and use only the `127.0.0.1` local connection.
- Delete unneeded tokens, audit logs, saved macros, and connector registrations using the steps above.
